// Geometry for judging a drawing *in context*.
// A drawing is rarely harmless or harmful on its own: someone can build something offensive out of
// many innocent strokes, or add a few lines to a drawing that is already on the ground. So whenever
// a piece is looked at (by Claude or by you), it is shown together with what is around it.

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

// how much of the neighbourhood to show around a piece
export const marginFor = bb => Math.max(150, Math.max(bb.x1 - bb.x0, bb.y1 - bb.y0) * .75);

export const touches = (a, b) => a.x1 >= b.x0 && a.x0 <= b.x1 && a.y1 >= b.y0 && a.y0 <= b.y1;
export const within = (a, b) => a.x0 >= b.x0 && a.x1 <= b.x1 && a.y0 >= b.y0 && a.y1 <= b.y1; // a lies inside b

// The pieces around `bb` (excluding row `id`): everything inside a frame around it, then everything
// touching what those pieces cover (a drawing bigger than the frame is shown further out), within limits.
export function neighbourhood(sql, id, bb, maxNumbers) {
  const m = marginFor(bb);
  let frame = { x0: bb.x0 - m, y0: bb.y0 - m, x1: bb.x1 + m, y1: bb.y1 + m };
  const limit = { x0: bb.x0 - 3 * m, y0: bb.y0 - 3 * m, x1: bb.x1 + 3 * m, y1: bb.y1 + 3 * m };
  const found = new Map();
  for (let pass = 0; pass < 2; pass++) {
    const rows = sql.exec(
      `SELECT id, strokes, status, x0, y0, x1, y1 FROM doodles WHERE id != ? AND x1 >= ? AND x0 <= ? AND y1 >= ? AND y0 <= ?`,
      id, frame.x0, frame.x1, frame.y0, frame.y1).toArray();
    for (const r of rows) found.set(r.id, r);
    if (pass === 0) for (const r of found.values()) {
      frame = { x0: Math.max(limit.x0, Math.min(frame.x0, r.x0)), y0: Math.max(limit.y0, Math.min(frame.y0, r.y0)),
                x1: Math.min(limit.x1, Math.max(frame.x1, r.x1)), y1: Math.min(limit.y1, Math.max(frame.y1, r.y1)) };
    }
  }
  const cx = (bb.x0 + bb.x1) / 2, cy = (bb.y0 + bb.y1) / 2;
  const nearest = [...found.values()].sort((a, b) =>
    Math.hypot((a.x0 + a.x1) / 2 - cx, (a.y0 + a.y1) / 2 - cy) - Math.hypot((b.x0 + b.x1) / 2 - cx, (b.y0 + b.y1) / 2 - cy));
  const context = []; let numbers = 0, near = 0;
  for (const r of nearest) {
    if (r.status === 'pending') near++;
    const strokes = JSON.parse(r.strokes), n = strokes.reduce((t, s) => t + s.p.length, 0);
    if (numbers + n > maxNumbers) continue;
    numbers += n; context.push(...strokes);
  }
  return { frame, context, near };
}
