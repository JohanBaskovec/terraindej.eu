// Geometry for judging a drawing *in context*.
// A drawing is rarely harmless or harmful on its own: someone can build something offensive out of
// many innocent strokes, add a few lines to a drawing that is already on the ground, or wipe chalk
// away so that what is left spells something. So whenever a change is looked at (by Claude or by
// you), it is shown together with what is around it.

export function bboxOf(strokes) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const s of strokes) {
    const r = Math.ceil(s.w / 2);
    for (let i = 0; i < s.p.length; i += 2) {
      x0 = Math.min(x0, s.p[i] - r); x1 = Math.max(x1, s.p[i] + r);
      y0 = Math.min(y0, s.p[i + 1] - r); y1 = Math.max(y1, s.p[i + 1] + r);
    }
  }
  return { x0, y0, x1, y1 };
}

// how much of the neighbourhood to show around a change
export const marginFor = bb => Math.max(150, Math.max(bb.x1 - bb.x0, bb.y1 - bb.y0) * .75);

export const touches = (a, b) => a.x1 >= b.x0 && a.x0 <= b.x1 && a.y1 >= b.y0 && a.y0 <= b.y1;
export const within = (a, b) => a.x0 >= b.x0 && a.x1 <= b.x1 && a.y0 >= b.y0 && a.y1 <= b.y1; // a lies inside b

const key = s => JSON.stringify(s);
const parse = t => (t ? JSON.parse(t) : []);
const numbers = list => list.reduce((n, s) => n + s.p.length, 0);

// What a set changes: strokes in the new version that weren't in the approved one, and the other way round.
// (Wiping part of a stroke shows up as the whole stroke removed, and the pieces left of it added.)
export function diff(before, after) {
  const was = new Set(before.map(key)), now = new Set(after.map(key));
  return {
    added: after.filter(s => !was.has(key(s))),
    removed: before.filter(s => !now.has(key(s))),
    kept: after.filter(s => was.has(key(s))),
  };
}

// Everybody else's chalk that could matter around `bb`: for each other set both its approved and its
// waiting version (whichever ends up on the ground), stroke by stroke. `own` are the change's
// own unchanged strokes, which are part of the picture too.
function others(sql, id, area) {
  const rows = sql.exec(
    `SELECT id, approved, pending, cx0, cy0, cx1, cy1 FROM sets WHERE id != ? AND (
       (approved IS NOT NULL AND ax1 >= ? AND ax0 <= ? AND ay1 >= ? AND ay0 <= ?) OR
       (pending IS NOT NULL AND px1 >= ? AND px0 <= ? AND py1 >= ? AND py0 <= ?))`,
    id, area.x0, area.x1, area.y0, area.y1, area.x0, area.x1, area.y0, area.y1).toArray();
  const strokes = [], waiting = [];
  for (const r of rows) {
    const seen = new Set();
    for (const s of [...parse(r.approved), ...parse(r.pending)]) {
      const k = key(s);
      if (seen.has(k)) continue;
      seen.add(k); strokes.push(s);
    }
    if (r.pending !== null && r.cx0 !== null) waiting.push({ x0: r.cx0, y0: r.cy0, x1: r.cx1, y1: r.cy1 });
  }
  return { strokes, waiting };
}

// The strokes around a change: everything inside a frame around it, then the frame grows to take in
// whatever those strokes cover (a drawing bigger than the frame is shown further out), within limits.
export function neighbourhood(sql, id, bb, own, maxNumbers) {
  const m = marginFor(bb);
  let frame = { x0: bb.x0 - m, y0: bb.y0 - m, x1: bb.x1 + m, y1: bb.y1 + m };
  const limit = { x0: bb.x0 - 3 * m, y0: bb.y0 - 3 * m, x1: bb.x1 + 3 * m, y1: bb.y1 + 3 * m };
  const { strokes, waiting } = others(sql, id, limit);
  const all = [...strokes, ...own].map(s => ({ s, b: bboxOf([s]) })).filter(o => touches(o.b, limit));
  for (const o of all) if (touches(o.b, frame)) {
    frame = { x0: Math.max(limit.x0, Math.min(frame.x0, o.b.x0)), y0: Math.max(limit.y0, Math.min(frame.y0, o.b.y0)),
              x1: Math.min(limit.x1, Math.max(frame.x1, o.b.x1)), y1: Math.min(limit.y1, Math.max(frame.y1, o.b.y1)) };
  }
  const cx = (bb.x0 + bb.x1) / 2, cy = (bb.y0 + bb.y1) / 2;
  const dist = b => Math.hypot((b.x0 + b.x1) / 2 - cx, (b.y0 + b.y1) / 2 - cy);
  const context = []; let n = 0;
  for (const o of all.filter(o => touches(o.b, frame)).sort((a, b) => dist(a.b) - dist(b.b))) {
    if (n + o.s.p.length > maxNumbers) continue;
    n += o.s.p.length; context.push(o.s);
  }
  return { frame, context, near: waiting.filter(w => touches(w, frame)).length };
}

// The whole ground (everybody else's chalk, and the change's own unchanged strokes), within a budget;
// `outside` tells whether any of it lies beyond `frame`.
export function wholeGround(sql, id, own, frame, maxNumbers) {
  const everywhere = { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 };
  const { strokes } = others(sql, id, everywhere);
  const out = []; let n = 0, outside = false;
  for (const s of [...own, ...strokes.reverse()]) { // newest sets first
    if (!within(bboxOf([s]), frame)) outside = true;
    if (n + s.p.length > maxNumbers) continue;
    n += s.p.length; out.push(s);
  }
  return { ground: out, outside };
}

export { numbers };
