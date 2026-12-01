// terraindej.eu — the chalk board behind the page.
//
// Visitors' drawings are POSTed to /api/doodles and wait in a queue ("pending"). Claude Haiku
// takes a first look and flags the ones that need attention (src/screen.js, optional).
// Nothing is shown to other visitors until a person has approved it on /admin.
// Static files (the page itself) are served by Workers Static Assets; only /api/* runs this code.
//
// The football score is one never-ending match for everybody: a goal is POSTed to /api/score, and
// every open page hears about it at once through a WebSocket on /api/score/live.

import { DurableObject } from 'cloudflare:workers';
import { screen } from './screen.js';
import { bboxOf, neighbourhood, within } from './context.js';

const COLORS = new Set(['chalk', 'yellow', 'pink', 'blue']);
const MAX_STROKES = 40;           // per submission
const MAX_STROKE_NUMS = 3000;     // x,y numbers per stroke
const MAX_NUMS = 6000;            // x,y numbers per submission
const MAX_BODY = 64 * 1024;
const MAX_PENDING = 300;          // whole queue
const MAX_PENDING_PER_VISITOR = 8;
const KEEP_PENDING_MS = 14 * 24 * 3600 * 1000;
const SHOW = 400;                 // newest approved submissions sent to visitors
const CONTEXT_NUMBERS = 6000;     // how much of the surroundings an admin card carries
const SCREEN_NUMBERS = 10000;     // …and what Claude is shown of them
const GROUND_NUMBERS = 40000;     // …and of the whole ground
const TEAMS = ['terre', 'ciel'];
const GOAL_BURST = 6;             // goals a visitor can score back to back…
const GOAL_EVERY_MS = 4000;       // …then one more every 4 s at most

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
    // added later: a first look by Claude Haiku (see screen.js), and where each piece is (to judge it in context)
    for (const col of ['verdict TEXT', 'category TEXT', 'reason TEXT', 'x0 INTEGER', 'y0 INTEGER', 'x1 INTEGER', 'y1 INTEGER']) {
      try { this.sql.exec(`ALTER TABLE doodles ADD COLUMN ${col}`); } catch { /* already there */ }
    }
    for (const r of this.sql.exec(`SELECT id, strokes FROM doodles WHERE x0 IS NULL`).toArray()) {
      const b = bboxOf(JSON.parse(r.strokes));
      this.sql.exec(`UPDATE doodles SET x0 = ?, y0 = ?, x1 = ?, y1 = ? WHERE id = ?`, b.x0, b.y0, b.x1, b.y1, r.id);
    }
    // the football match
    this.sql.exec(`CREATE TABLE IF NOT EXISTS score (team TEXT PRIMARY KEY, goals INTEGER NOT NULL DEFAULT 0)`);
    for (const t of TEAMS) this.sql.exec(`INSERT OR IGNORE INTO score (team) VALUES (?)`, t);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // keep-alives don't wake us up
    this.shots = new Map(); // visitor → { tokens, t }: forgotten whenever the object sleeps, which is fine
  }

  /* ── football ── */
  score() {
    const out = {};
    for (const r of this.sql.exec(`SELECT team, goals FROM score`).toArray()) out[r.team] = r.goals;
    return out;
  }

  goal(visitor, team) {
    if (!TEAMS.includes(team)) return { status: 400, error: 'no such team' };
    const now = Date.now(), b = this.shots.get(visitor) || { tokens: GOAL_BURST, t: now };
    b.tokens = Math.min(GOAL_BURST, b.tokens + (now - b.t) / GOAL_EVERY_MS); b.t = now;
    if (b.tokens < 1) return { status: 429, error: 'slow down', score: this.score() };
    b.tokens--; this.shots.set(visitor, b);
    if (this.shots.size > 5000) for (const [k, v] of this.shots) if (now - v.t > 60_000) this.shots.delete(k);
    this.sql.exec(`UPDATE score SET goals = goals + 1 WHERE team = ?`, team);
    const score = this.score(), msg = JSON.stringify(score);
    for (const ws of this.ctx.getWebSockets()) try { ws.send(msg); } catch { /* already gone */ }
    return { status: 200, score };
  }

  async fetch(req) { // only ever a WebSocket for the live score
    if (req.headers.get('upgrade') !== 'websocket') return new Response('expected a websocket', { status: 426 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server); // hibernatable: an idle page costs nothing
    server.send(JSON.stringify(this.score()));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage() { /* pages only listen (pings are answered automatically) */ }
  webSocketClose(ws) { try { ws.close(1000, 'bye'); } catch { /* already closed */ } }
  webSocketError() { /* the runtime closes it */ }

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
    const b = bboxOf(strokes);
    const { id } = this.sql.exec(
      `INSERT INTO doodles (strokes, visitor, created_at, x0, y0, x1, y1) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      JSON.stringify(strokes), visitor, now, b.x0, b.y0, b.x1, b.y1).one();
    return { status: 201, id };
  }

  approved(limit = SHOW, newestFirst = false) {
    const rows = this.sql.exec(
      `SELECT id, strokes, created_at FROM doodles WHERE status = 'approved' ORDER BY id DESC LIMIT ?`, limit).toArray();
    if (!newestFirst) rows.reverse();
    return rows.map(r => ({ id: r.id, created_at: r.created_at, strokes: JSON.parse(r.strokes) }));
  }

  // What an admin card needs: the piece, what is around it, and who else is waiting next to it.
  #card(r) {
    const strokes = JSON.parse(r.strokes), bb = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 };
    const { frame, context, near } = neighbourhood(this.sql, r.id, bb, CONTEXT_NUMBERS);
    const same = r.visitor
      ? this.sql.exec(`SELECT COUNT(*) AS n FROM doodles WHERE status = 'pending' AND visitor = ? AND id != ?`, r.visitor, r.id).one().n : 0;
    return {
      id: r.id, created_at: r.created_at, strokes, frame, context, near, sameSender: same,
      verdict: r.verdict, category: r.category, reason: r.reason, // null until the first look is done
    };
  }

  pending(limit = 50) {
    const rows = this.sql.exec(
      `SELECT id, strokes, created_at, visitor, verdict, category, reason, x0, y0, x1, y1 FROM doodles WHERE status = 'pending' ORDER BY id LIMIT ?`, limit).toArray();
    const total = this.sql.exec(`SELECT COUNT(*) AS n FROM doodles WHERE status = 'pending'`).one().n;
    return { total, items: rows.map(r => this.#card(r)) };
  }

  live(limit = 60) { // newest approved, each with its surroundings, so you can tell which piece to remove
    const rows = this.sql.exec(
      `SELECT id, strokes, created_at, NULL AS visitor, NULL AS verdict, NULL AS category, NULL AS reason, x0, y0, x1, y1 FROM doodles WHERE status = 'approved' ORDER BY id DESC LIMIT ?`, limit).toArray();
    return rows.map(r => this.#card(r));
  }

  // everything on the ground, for the "Ground" view: what visitors see, and what is waiting
  ground() {
    const take = (status, cap) => {
      const out = []; let n = 0;
      for (const r of this.sql.exec(`SELECT strokes FROM doodles WHERE status = ? ORDER BY id DESC`, status).toArray()) {
        const strokes = JSON.parse(r.strokes), k = strokes.reduce((t, s) => t + s.p.length, 0);
        if (n + k > cap) break;
        n += k; out.push(...strokes);
      }
      return out;
    };
    return { live: take('approved', GROUND_NUMBERS * 2), pending: take('pending', GROUND_NUMBERS) };
  }

  // What Claude looks at for a new piece: the piece, its surroundings and, if there is more ground
  // elsewhere, the whole ground — so something spread over several pieces is still seen as a whole.
  forScreening(id) {
    const r = this.sql.exec(`SELECT id, strokes, x0, y0, x1, y1 FROM doodles WHERE id = ? AND status = 'pending'`, id).toArray()[0];
    if (!r) return null; // already dealt with
    const bb = { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 };
    const { frame, context, near } = neighbourhood(this.sql, id, bb, SCREEN_NUMBERS);
    const ground = []; let n = 0, outside = false;
    for (const o of this.sql.exec(`SELECT strokes, x0, y0, x1, y1 FROM doodles WHERE id != ? ORDER BY id DESC`, id).toArray()) {
      if (!within({ x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1 }, frame)) outside = true;
      const strokes = JSON.parse(o.strokes), k = strokes.reduce((t, s) => t + s.p.length, 0);
      if (n + k > GROUND_NUMBERS) continue;
      n += k; ground.push(...strokes);
    }
    return { piece: JSON.parse(r.strokes), frame, context, near, ground, outside };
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
      if (env.ANTHROPIC_API_KEY) ctx.waitUntil((async () => { // a first look by Claude, in context
        const job = await board.forScreening(r.id);
        const v = job && await screen(env, job);
        if (v) await board.setVerdict(r.id, v.verdict, v.category, v.reason);
      })());
      return json({ id: r.id }, 201);
    }

    if (path === '/api/score' && req.method === 'GET') return json(await board.score());

    if (path === '/api/score/live') return board.fetch(req); // WebSocket

    if (path === '/api/score' && req.method === 'POST') { // somebody scored
      const origin = req.headers.get('origin');
      if (origin && new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403);
      const body = await readJSON(req);
      const r = await board.goal(await visitorHash(req, env), body && body.team);
      return r.score ? json(r.score, r.status) : json({ error: r.error }, r.status);
    }

    if (path.startsWith('/api/admin/')) {
      const denied = await adminCheck(req, env);
      if (denied) return denied;
      if (path === '/api/admin/pending' && req.method === 'GET') return json(await board.pending());
      if (path === '/api/admin/live' && req.method === 'GET') return json({ items: await board.live() });
      if (path === '/api/admin/ground' && req.method === 'GET') return json(await board.ground());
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
