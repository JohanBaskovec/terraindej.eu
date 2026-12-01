// terraindej.eu — the chalk board behind the page.
//
// Each visitor's drawings are one *set*, owned by a secret their browser made up. Whenever the set
// changes (chalk drawn, or wiped away with the sponge) the page sends the whole of it to
// PUT /api/drawing. Everybody keeps seeing the last approved version until a person has approved the
// new one on /admin; Claude Haiku takes a first look at each change and flags the ones that need
// attention (src/screen.js, optional). Wiping everything is the one change that needs no check: it
// takes effect at once.
// Static files (the page itself) are served by Workers Static Assets; only /api/* runs this code.
//
// The football score is one never-ending match for everybody: a goal is POSTed to /api/score, and
// every open page hears about it at once through a WebSocket on /api/score/live.

import { DurableObject } from 'cloudflare:workers';
import { screen } from './screen.js';
import { bboxOf, diff, neighbourhood, wholeGround, numbers } from './context.js';

const COLORS = new Set(['chalk', 'yellow', 'pink', 'blue']);
const MAX_STROKE_NUMS = 3000;     // x,y numbers per stroke
const SET = { strokes: 600, nums: 24000 };   // a visitor's whole set
const PIECE = { strokes: 40, nums: 6000 };   // the old way: one piece at a time (pages loaded before the change)
const MAX_BODY = 256 * 1024;
const MAX_PENDING = 300;          // versions waiting, all visitors together
const MAX_PENDING_PER_VISITOR = 8;
const KEEP_PENDING_MS = 14 * 24 * 3600 * 1000;
const KEEP_REJECTED_MS = 30 * 24 * 3600 * 1000; // how long a set with nothing approved remembers it was turned down
const SEND_BURST = 12, SEND_EVERY_MS = 3000; // versions a visitor can send back to back, then one every 3 s
const SHOW = 400;                 // newest approved sets sent to visitors
const CONTEXT_NUMBERS = 6000;     // how much of the surroundings an admin card carries
const SCREEN_NUMBERS = 10000;     // …and what Claude is shown of them
const GROUND_NUMBERS = 40000;     // …and of the whole ground
const TEAMS = ['terre', 'ciel'];
const GOAL_BURST = 6;             // goals a visitor can score back to back…
const GOAL_EVERY_MS = 4000;       // …then one more every 4 s at most

const parse = t => (t ? JSON.parse(t) : []);
const box = strokes => (strokes.length ? bboxOf(strokes) : { x0: null, y0: null, x1: null, y1: null });
const union = (a, b) => (a.x0 === null ? b : b.x0 === null ? a
  : { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) });
const randomOwner = () => 'piece:' + crypto.randomUUID(); // a set nobody holds the secret of: it can't be changed

class Bucket { // a few in a row, then one every so often
  constructor(burst, every) { this.burst = burst; this.every = every; this.map = new Map(); }
  take(who) {
    const now = Date.now(), b = this.map.get(who) || { tokens: this.burst, t: now };
    b.tokens = Math.min(this.burst, b.tokens + (now - b.t) / this.every); b.t = now;
    if (b.tokens < 1) return false;
    b.tokens--; this.map.set(who, b);
    if (this.map.size > 5000) for (const [k, v] of this.map) if (now - v.t > 60_000) this.map.delete(k);
    return true;
  }
}

/* ── storage: one Durable Object with a little SQLite database ───────────── */
export class Board extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL UNIQUE,  -- SHA-256 of the secret the visitor's browser holds ('piece:…' = nobody's: frozen)
      approved TEXT,               -- strokes everybody sees (NULL: nothing yet)
      pending TEXT,                -- the version waiting for review (NULL: none)
      visitor TEXT,                -- salted hash of the IP that sent the waiting version; dropped once reviewed
      pending_at INTEGER,          -- also identifies the waiting version
      approved_at INTEGER,
      verdict TEXT, category TEXT, reason TEXT,   -- Claude's first look at the waiting version
      ax0 INTEGER, ay0 INTEGER, ax1 INTEGER, ay1 INTEGER,  -- extent of the approved version
      px0 INTEGER, py0 INTEGER, px1 INTEGER, py1 INTEGER,  -- …of the waiting one
      cx0 INTEGER, cy0 INTEGER, cx1 INTEGER, cy1 INTEGER   -- …of what it changes
    )`);
    this.#migrate();
    // added later: when the last version was turned down (or taken down), so the visitor's page can go back to what is approved
    try { this.sql.exec(`ALTER TABLE sets ADD COLUMN rejected_at INTEGER`); } catch { /* already there */ }
    // the football match
    this.sql.exec(`CREATE TABLE IF NOT EXISTS score (team TEXT PRIMARY KEY, goals INTEGER NOT NULL DEFAULT 0)`);
    for (const t of TEAMS) this.sql.exec(`INSERT OR IGNORE INTO score (team) VALUES (?)`, t);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); // keep-alives don't wake us up
    this.shots = new Bucket(GOAL_BURST, GOAL_EVERY_MS); // forgotten whenever the object sleeps, which is fine
    this.sends = new Bucket(SEND_BURST, SEND_EVERY_MS);
  }

  // Drawings used to be stored piece by piece. Each old piece becomes a frozen set of its own, with the
  // same id (so it looks exactly the same: the chalk texture is seeded by it). The old table is kept, renamed.
  #migrate() {
    const old = this.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'doodles'`).toArray().length;
    if (!old) return;
    this.ctx.storage.transactionSync(() => {
      const cols = this.sql.exec(`PRAGMA table_info(doodles)`).toArray().map(c => c.name);
      const has = c => cols.includes(c);
      for (const r of this.sql.exec(`SELECT * FROM doodles`).toArray()) {
        const strokes = JSON.parse(r.strokes), b = bboxOf(strokes), live = r.status === 'approved';
        this.sql.exec(
          `INSERT INTO sets (id, owner, approved, pending, visitor, pending_at, approved_at, verdict, category, reason,
             ax0, ay0, ax1, ay1, px0, py0, px1, py1, cx0, cy0, cx1, cy1)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.id, randomOwner(), live ? r.strokes : null, live ? null : r.strokes, live ? null : r.visitor,
          live ? null : r.created_at, live ? r.created_at : null,
          has('verdict') ? r.verdict : null, has('category') ? r.category : null, has('reason') ? r.reason : null,
          ...(live ? [b.x0, b.y0, b.x1, b.y1, null, null, null, null, null, null, null, null]
                   : [null, null, null, null, b.x0, b.y0, b.x1, b.y1, b.x0, b.y0, b.x1, b.y1]));
      }
      this.sql.exec(`ALTER TABLE doodles RENAME TO doodles_before_sets`);
    });
  }

  #tidy() { // forget versions nobody reviewed in time, and sets left with nothing in them
    this.sql.exec(`UPDATE sets SET pending = NULL, visitor = NULL, pending_at = NULL, verdict = NULL, category = NULL, reason = NULL,
      px0 = NULL, py0 = NULL, px1 = NULL, py1 = NULL, cx0 = NULL, cy0 = NULL, cx1 = NULL, cy1 = NULL
      WHERE pending IS NOT NULL AND pending_at < ?`, Date.now() - KEEP_PENDING_MS);
    this.sql.exec(`DELETE FROM sets WHERE approved IS NULL AND pending IS NULL AND (rejected_at IS NULL OR rejected_at < ?)`, Date.now() - KEEP_REJECTED_MS);
  }

  #wait(id, strokes, visitor, approved) { // store `strokes` as the version of set `id` waiting for review
    const p = box(strokes), { added, removed } = diff(approved, strokes), at = Date.now();
    const c = added.length || removed.length ? box([...added, ...removed]) : p; // (only the order changed: look at all of it)
    this.sql.exec(`UPDATE sets SET pending = ?, visitor = ?, pending_at = ?, verdict = NULL, category = NULL, reason = NULL, rejected_at = NULL,
      px0 = ?, py0 = ?, px1 = ?, py1 = ?, cx0 = ?, cy0 = ?, cx1 = ?, cy1 = ? WHERE id = ?`,
      JSON.stringify(strokes), visitor, at, p.x0, p.y0, p.x1, p.y1, c.x0, c.y0, c.x1, c.y1, id);
    return at;
  }

  #roomFor(visitor, except) { // is there room in the queue for one more waiting version?
    const queue = this.sql.exec(`SELECT COUNT(*) AS n FROM sets WHERE pending IS NOT NULL AND id != ?`, except).one().n;
    if (queue >= MAX_PENDING) return { status: 503, error: 'queue full' };
    const mine = this.sql.exec(`SELECT COUNT(*) AS n FROM sets WHERE pending IS NOT NULL AND visitor = ? AND id != ?`, visitor, except).one().n;
    if (mine >= MAX_PENDING_PER_VISITOR) return { status: 429, error: 'too many waiting' };
    return null;
  }

  // A visitor's whole set, as it is now. → { status, id, at (when something now waits for review), live (approved chalk changed) }
  put(owner, visitor, strokes) {
    this.#tidy();
    if (!this.sends.take(visitor)) return { status: 429, error: 'slow down' };
    const row = this.sql.exec(`SELECT id, approved, pending FROM sets WHERE owner = ?`, owner).toArray()[0];
    if (!strokes.length) { // wiping everything can't draw anything: no need to wait for a check
      if (row) this.sql.exec(`DELETE FROM sets WHERE id = ?`, row.id);
      return { status: 200, id: null, live: !!(row && row.approved) };
    }
    const text = JSON.stringify(strokes);
    if (row && row.pending === text) return { status: 200, id: row.id }; // already waiting
    if (row && row.approved === text) { // back to what is already approved: nothing to check
      this.sql.exec(`UPDATE sets SET rejected_at = NULL, pending = NULL, visitor = NULL, pending_at = NULL, verdict = NULL, category = NULL, reason = NULL,
        px0 = NULL, py0 = NULL, px1 = NULL, py1 = NULL, cx0 = NULL, cy0 = NULL, cx1 = NULL, cy1 = NULL WHERE id = ?`, row.id);
      return { status: 200, id: row.id };
    }
    const full = this.#roomFor(visitor, row ? row.id : -1);
    if (full) return full;
    const id = row ? row.id : this.sql.exec(`INSERT INTO sets (owner) VALUES (?) RETURNING id`, owner).one().id;
    return { status: 200, id, at: this.#wait(id, strokes, visitor, parse(row && row.approved)) };
  }

  // The old way, from pages loaded before sets existed: one piece, which nobody can change afterwards.
  submitPiece(visitor, strokes) {
    this.#tidy();
    const full = this.#roomFor(visitor, -1);
    if (full) return full;
    const id = this.sql.exec(`INSERT INTO sets (owner) VALUES (?) RETURNING id`, randomOwner()).one().id;
    return { status: 201, id, at: this.#wait(id, strokes, visitor, []) };
  }

  // How a visitor's own set stands, for their page: what is approved, whether a version is waiting,
  // and whether the last one was turned down (then the page goes back to what is approved).
  mine(owner) {
    const r = this.sql.exec(`SELECT id, approved, pending, rejected_at FROM sets WHERE owner = ?`, owner).toArray()[0];
    if (!r) return { id: null, approved: [], waiting: false, rejected: false };
    return { id: r.id, approved: parse(r.approved), waiting: r.pending !== null, rejected: r.pending === null && r.rejected_at !== null };
  }

  setVerdict(id, at, verdict, category, reason) { // only if that version is still the one waiting
    this.sql.exec(`UPDATE sets SET verdict = ?, category = ?, reason = ? WHERE id = ? AND pending_at = ?`, verdict, category, reason, id, at);
  }

  approved(limit = SHOW) {
    const rows = this.sql.exec(
      `SELECT id, approved, approved_at FROM sets WHERE approved IS NOT NULL ORDER BY id DESC LIMIT ?`, limit).toArray();
    return rows.reverse().map(r => ({ id: r.id, created_at: r.approved_at, strokes: JSON.parse(r.approved) }));
  }

  // What an admin card needs: what the waiting version adds and wipes away, what is around it,
  // and who else is waiting next to it.
  #card(r) {
    const before = parse(r.approved), after = parse(r.pending), { added, removed, kept } = diff(before, after);
    const bb = { x0: r.cx0, y0: r.cy0, x1: r.cx1, y1: r.cy1 };
    const { frame, context, near } = neighbourhood(this.sql, r.id, bb, kept, CONTEXT_NUMBERS);
    const same = r.visitor
      ? this.sql.exec(`SELECT COUNT(*) AS n FROM sets WHERE pending IS NOT NULL AND visitor = ? AND id != ?`, r.visitor, r.id).one().n : 0;
    return {
      id: r.id, at: r.pending_at, created_at: r.pending_at, strokes: added, removed, frame, context, near, sameSender: same,
      edit: before.length > 0, verdict: r.verdict, category: r.category, reason: r.reason, // null until the first look is done
    };
  }

  pending(limit = 50) {
    const rows = this.sql.exec(`SELECT * FROM sets WHERE pending IS NOT NULL ORDER BY pending_at LIMIT ?`, limit).toArray();
    const total = this.sql.exec(`SELECT COUNT(*) AS n FROM sets WHERE pending IS NOT NULL`).one().n;
    return { total, items: rows.map(r => this.#card(r)) };
  }

  live(limit = 60) { // newest approved, each with its surroundings, so you can tell which one to remove
    const rows = this.sql.exec(`SELECT id, approved, approved_at, ax0, ay0, ax1, ay1 FROM sets WHERE approved IS NOT NULL ORDER BY approved_at DESC LIMIT ?`, limit).toArray();
    return rows.map(r => {
      const strokes = JSON.parse(r.approved), bb = { x0: r.ax0, y0: r.ay0, x1: r.ax1, y1: r.ay1 };
      const { frame, context } = neighbourhood(this.sql, r.id, bb, [], CONTEXT_NUMBERS);
      return { id: r.id, at: r.approved_at, created_at: r.approved_at, strokes, frame, context };
    });
  }

  // everything on the ground, for the "Ground" view: what visitors see, and what waiting versions would add
  ground() {
    const live = [], pending = []; let n = 0, m = 0;
    for (const r of this.sql.exec(`SELECT approved, pending FROM sets ORDER BY id DESC`).toArray()) {
      const a = parse(r.approved), k = numbers(a);
      if (a.length && n + k <= GROUND_NUMBERS * 2) { n += k; live.push(...a); }
      if (r.pending) {
        const add = diff(a, parse(r.pending)).added, j = numbers(add);
        if (m + j <= GROUND_NUMBERS) { m += j; pending.push(...add); }
      }
    }
    return { live, pending };
  }

  // What Claude looks at for a waiting version: what it adds among what is around it (the picture as it
  // would be), what it wipes away (the picture before), and the whole ground if there is more elsewhere.
  forScreening(id, at) {
    const r = this.sql.exec(`SELECT * FROM sets WHERE id = ? AND pending_at = ?`, id, at).toArray()[0];
    if (!r) return null; // already reviewed, or replaced by a newer version
    const { added, removed, kept } = diff(parse(r.approved), parse(r.pending));
    const bb = { x0: r.cx0, y0: r.cy0, x1: r.cx1, y1: r.cy1 };
    const { frame, context, near } = neighbourhood(this.sql, id, bb, kept, SCREEN_NUMBERS);
    const { ground, outside } = wholeGround(this.sql, id, kept, frame, GROUND_NUMBERS);
    return { added, removed, frame, context, near, ground, outside };
  }

  // approve: the waiting version becomes what everybody sees. reject: it is dropped (the approved one stays).
  // remove: the approved version is taken down. approve/reject name the version ({ id, at }), so a newer one
  // sent while you were looking isn't approved unseen.
  review(approve, reject, remove) {
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const { id, at } of approve) this.sql.exec(
        `UPDATE sets SET approved = pending, approved_at = ?, rejected_at = NULL, ax0 = px0, ay0 = py0, ax1 = px1, ay1 = py1,
           pending = NULL, visitor = NULL, pending_at = NULL, verdict = NULL, category = NULL, reason = NULL,
           px0 = NULL, py0 = NULL, px1 = NULL, py1 = NULL, cx0 = NULL, cy0 = NULL, cx1 = NULL, cy1 = NULL
         WHERE id = ? AND pending_at = ?`, now, id, at);
      for (const { id, at } of reject) this.sql.exec(
        `UPDATE sets SET pending = NULL, visitor = NULL, pending_at = NULL, verdict = NULL, category = NULL, reason = NULL, rejected_at = ?,
           px0 = NULL, py0 = NULL, px1 = NULL, py1 = NULL, cx0 = NULL, cy0 = NULL, cx1 = NULL, cy1 = NULL
         WHERE id = ? AND pending_at = ?`, now, id, at);
      for (const id of remove) this.sql.exec(
        `UPDATE sets SET approved = NULL, approved_at = NULL, rejected_at = ?, ax0 = NULL, ay0 = NULL, ax1 = NULL, ay1 = NULL WHERE id = ?`, now, id);
    });
  }

  /* ── football ── */
  score() {
    const out = {};
    for (const r of this.sql.exec(`SELECT team, goals FROM score`).toArray()) out[r.team] = r.goals;
    return out;
  }

  goal(visitor, team) {
    if (!TEAMS.includes(team)) return { status: 400, error: 'no such team' };
    if (!this.shots.take(visitor)) return { status: 429, error: 'slow down', score: this.score() };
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
}

/* ── helpers ─────────────────────────────────────────────────────────────── */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

// Never trust the browser: rebuild every stroke from known-good values.
function clean(list, max) {
  if (!Array.isArray(list) || list.length > max.strokes) return null;
  const out = []; let total = 0;
  for (const s of list) {
    if (!s || !COLORS.has(s.c) || !Array.isArray(s.p)) return null;
    const n = s.p.length, w = Math.round(Number(s.w));
    if (n < 2 || n % 2 || n > MAX_STROKE_NUMS || !(w >= 3 && w <= 12)) return null;
    if ((total += n) > max.nums) return null;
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
const versions = v => Array.isArray(v)
  ? v.filter(x => x && Number.isSafeInteger(x.id) && Number.isSafeInteger(x.at)).slice(0, 500).map(x => ({ id: x.id, at: x.at })) : [];

async function readJSON(req) {
  if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return null;
  const text = await req.text();
  if (text.length > MAX_BODY) return null;
  try { return JSON.parse(text); } catch { return null; }
}

const sameSite = (req, url) => { const o = req.headers.get('origin'); return !o || new URL(o).host === url.host; };

/* ── routes ──────────────────────────────────────────────────────────────── */
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), path = url.pathname.replace(/\/$/, '');
    const board = env.BOARD.get(env.BOARD.idFromName('main'));
    const cache = caches.default, cacheKey = new Request(`${url.origin}/api/doodles`);
    const check = (id, at) => { // a first look by Claude at a waiting version, in context
      if (!env.ANTHROPIC_API_KEY || !at) return;
      ctx.waitUntil((async () => {
        const job = await board.forScreening(id, at);
        const v = job && await screen(env, job);
        if (v) await board.setVerdict(id, at, v.verdict, v.category, v.reason);
      })());
    };

    if (path === '/api/doodles' && req.method === 'GET') { // what everybody sees
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
      const res = json({ items: await board.approved() }, 200, { 'cache-control': 'public, max-age=60' });
      ctx.waitUntil(cache.put(cacheKey, res.clone()));
      return res;
    }

    if (path === '/api/drawing' && req.method === 'PUT') { // a visitor's whole set, as it is now
      if (!sameSite(req, url)) return json({ error: 'forbidden' }, 403);
      if (!env.ADMIN_TOKEN) return json({ error: 'moderation is not set up' }, 503); // nobody could check it
      const body = await readJSON(req), secret = body && body.secret;
      if (typeof secret !== 'string' || !/^[0-9a-f]{32,128}$/.test(secret)) return json({ error: 'bad secret' }, 400);
      const strokes = clean(body.strokes, SET);
      if (!strokes) return json({ error: 'bad drawing' }, 400);
      const r = await board.put(hex(await sha(`set|${secret}`)), await visitorHash(req, env), strokes);
      if (r.error) return json({ error: r.error }, r.status);
      if (r.live) ctx.waitUntil(cache.delete(cacheKey));
      check(r.id, r.at);
      return json({ id: r.id }, r.status);
    }

    if (path === '/api/drawing/mine' && req.method === 'POST') { // how my set stands (POST, so the secret stays out of URLs)
      if (!sameSite(req, url)) return json({ error: 'forbidden' }, 403);
      const body = await readJSON(req), secret = body && body.secret;
      if (typeof secret !== 'string' || !/^[0-9a-f]{32,128}$/.test(secret)) return json({ error: 'bad secret' }, 400);
      return json(await board.mine(hex(await sha(`set|${secret}`))));
    }

    if (path === '/api/doodles' && req.method === 'POST') { // the old way: one piece at a time
      if (!sameSite(req, url)) return json({ error: 'forbidden' }, 403);
      if (!env.ADMIN_TOKEN) return json({ error: 'moderation is not set up' }, 503);
      const body = await readJSON(req), strokes = clean(body && body.strokes, PIECE);
      if (!strokes || !strokes.length) return json({ error: 'bad drawing' }, 400);
      const r = await board.submitPiece(await visitorHash(req, env), strokes);
      if (r.error) return json({ error: r.error }, r.status);
      check(r.id, r.at);
      return json({ id: r.id }, 201);
    }

    if (path === '/api/score' && req.method === 'GET') return json(await board.score());

    if (path === '/api/score/live') return board.fetch(req); // WebSocket

    if (path === '/api/score' && req.method === 'POST') { // somebody scored
      if (!sameSite(req, url)) return json({ error: 'forbidden' }, 403);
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
        await board.review(versions(body.approve), versions(body.reject), ids(body.remove));
        ctx.waitUntil(cache.delete(cacheKey));
        return json({ ok: true });
      }
    }
    return json({ error: 'not found' }, 404);
  },
};
