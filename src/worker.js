// terraindej.eu — the chalk board behind the page.
//
// Visitors' drawings are POSTed to /api/doodles and wait in a queue ("pending"). Claude Haiku
// takes a first look and flags the ones that need attention (src/screen.js, optional).
// Nothing is shown to other visitors until a person has approved it on /admin.
// Static files (the page itself) are served by Workers Static Assets; only /api/* runs this code.

import { DurableObject } from 'cloudflare:workers';
import { screen } from './screen.js';

const COLORS = new Set(['chalk', 'yellow', 'pink', 'blue']);
const MAX_STROKES = 40;           // per submission
const MAX_STROKE_NUMS = 3000;     // x,y numbers per stroke
const MAX_NUMS = 6000;            // x,y numbers per submission
const MAX_BODY = 64 * 1024;
const MAX_PENDING = 300;          // whole queue
const MAX_PENDING_PER_VISITOR = 8;
const KEEP_PENDING_MS = 14 * 24 * 3600 * 1000;
const SHOW = 400;                 // newest approved submissions sent to visitors

/* ── storage: one Durable Object with a little SQLite database ───────────── */
export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS doodles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      strokes TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved')),
      visitor TEXT,              -- salted hash, only kept while pending
      created_at INTEGER NOT NULL
    )`);
    for (const col of ['verdict', 'category', 'reason']) { // added later: a first look by Claude Haiku (see screen.js)
      try { this.sql.exec(`ALTER TABLE doodles ADD COLUMN ${col} TEXT`); } catch { /* already there */ }
    }
  }

  setVerdict(id, verdict, category, reason) {
    this.sql.exec(`UPDATE doodles SET verdict = ?, category = ?, reason = ? WHERE id = ? AND status = 'pending'`, verdict, category, reason, id);
  }

  submit(visitor, strokes) {
    const now = Date.now();
    this.sql.exec(`DELETE FROM doodles WHERE status = 'pending' AND created_at < ?`, now - KEEP_PENDING_MS);
    const queue = this.sql.exec(`SELECT COUNT(*) AS n FROM doodles WHERE status = 'pending'`).one().n;
    if (queue >= MAX_PENDING) return { status: 503, error: 'queue full' };
    const mine = this.sql.exec(`SELECT COUNT(*) AS n FROM doodles WHERE status = 'pending' AND visitor = ?`, visitor).one().n;
    if (mine >= MAX_PENDING_PER_VISITOR) return { status: 429, error: 'too many waiting' };
    const { id } = this.sql.exec(
      `INSERT INTO doodles (strokes, visitor, created_at) VALUES (?, ?, ?) RETURNING id`,
      JSON.stringify(strokes), visitor, now).one();
    return { status: 201, id };
  }

  approved(limit = SHOW, newestFirst = false) {
    const rows = this.sql.exec(
      `SELECT id, strokes, created_at FROM doodles WHERE status = 'approved' ORDER BY id DESC LIMIT ?`, limit).toArray();
    if (!newestFirst) rows.reverse();
    return rows.map(r => ({ id: r.id, created_at: r.created_at, strokes: JSON.parse(r.strokes) }));
  }

  pending(limit = 100) {
    const rows = this.sql.exec(
      `SELECT id, strokes, created_at, verdict, category, reason FROM doodles WHERE status = 'pending' ORDER BY id LIMIT ?`, limit).toArray();
    const total = this.sql.exec(`SELECT COUNT(*) AS n FROM doodles WHERE status = 'pending'`).one().n;
    return {
      total,
      items: rows.map(r => ({
        id: r.id, created_at: r.created_at, strokes: JSON.parse(r.strokes),
        verdict: r.verdict, category: r.category, reason: r.reason, // null until the first look is done
      })),
    };
  }

  // approve: pending → visible (and forget who sent it). remove: gone for good, whatever its state.
  review(approve, remove) {
    this.ctx.storage.transactionSync(() => {
      for (const id of approve) this.sql.exec(`UPDATE doodles SET status = 'approved', visitor = NULL WHERE id = ? AND status = 'pending'`, id);
      for (const id of remove) this.sql.exec(`DELETE FROM doodles WHERE id = ?`, id);
    });
  }
}

/* ── helpers ─────────────────────────────────────────────────────────────── */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

// Never trust the browser: rebuild every stroke from known-good values.
function clean(body) {
  const list = body && body.strokes;
  if (!Array.isArray(list) || !list.length || list.length > MAX_STROKES) return null;
  const out = []; let total = 0;
  for (const s of list) {
    if (!s || !COLORS.has(s.c) || !Array.isArray(s.p)) return null;
    const n = s.p.length, w = Math.round(Number(s.w));
    if (n < 2 || n % 2 || n > MAX_STROKE_NUMS || !(w >= 3 && w <= 12)) return null;
    if ((total += n) > MAX_NUMS) return null;
    const p = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = Number(s.p[i]);
      const lo = i % 2 ? 0 : -3000, hi = i % 2 ? 10000 : 3000; // x is relative to the middle of the page
      if (!Number.isFinite(v) || v < lo || v > hi) return null;
      p[i] = Math.round(v);
    }
    out.push({ c: s.c, w, p });
  }
  return out;
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async text => crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));

async function visitorHash(req, env) { // so one person can't fill the queue; the admin token doubles as the salt
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  return hex(await sha(`${ip}|${env.ADMIN_TOKEN}`)).slice(0, 32);
}

async function adminCheck(req, env) {
  if (!env.ADMIN_TOKEN) return json({ error: 'ADMIN_TOKEN is not set on this Worker' }, 503);
  const given = (req.headers.get('authorization') || '').replace(/^Bearer /i, '');
  const [a, b] = await Promise.all([sha(given), sha(env.ADMIN_TOKEN)]);
  return crypto.subtle.timingSafeEqual(a, b) ? null : json({ error: 'wrong token' }, 401);
}

const ids = v => Array.isArray(v) ? v.filter(Number.isSafeInteger).slice(0, 500) : [];

async function readJSON(req) {
  if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/* ── routes ──────────────────────────────────────────────────────────────── */
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), path = url.pathname.replace(/\/$/, '');
    const board = env.BOARD.get(env.BOARD.idFromName('main'));
    const cache = caches.default, cacheKey = new Request(`${url.origin}/api/doodles`);

    if (path === '/api/doodles' && req.method === 'GET') { // what everybody sees
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const res = json({ items: await board.approved() }, 200, { 'cache-control': 'public, max-age=60' });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    }

    if (path === '/api/doodles' && req.method === 'POST') { // a visitor hands in a drawing
      const origin = req.headers.get('origin');
      if (origin && new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403);
      if (!env.ADMIN_TOKEN) return json({ error: 'moderation is not set up' }, 503); // nobody could check it
      const strokes = clean(await readJSON(req));
      if (!strokes) return json({ error: 'bad drawing' }, 400);
      const r = await board.submit(await visitorHash(req, env), strokes);
      if (!r.id) return json({ error: r.error }, r.status);
      ctx.waitUntil(screen(env, strokes).then(v => v && board.setVerdict(r.id, v.verdict, v.category, v.reason)));
      return json({ id: r.id }, 201);
    }

    if (path.startsWith('/api/admin/')) {
      const denied = await adminCheck(req, env);
      if (denied) return denied;
      if (path === '/api/admin/pending' && req.method === 'GET') return json(await board.pending());
      if (path === '/api/admin/live' && req.method === 'GET') return json({ items: await board.approved(200, true) });
      if (path === '/api/admin/review' && req.method === 'POST') {
        const body = await readJSON(req);
        if (!body) return json({ error: 'bad request' }, 400);
        await board.review(ids(body.approve), ids(body.remove));
        ctx.waitUntil(cache.delete(cacheKey));
        return json({ ok: true });
      }
    }
    return json({ error: 'not found' }, 404);
  },
};
