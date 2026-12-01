// Turns a drawing (the strokes visitors sent) into a small PNG, without any canvas:
// Workers have none, and drawing the picture here from the same strokes that would be shown
// means a visitor can't send one picture to the checker and another to the page.

const BACKGROUND = 74;                                                  // asphalt
const INK = { chalk: 240, yellow: 228, pink: 205, blue: 212 };          // grey levels: shape is what matters
const CONTEXT_INK = 125;                                                // what is already on the ground, dimmer

function crcTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
}
const CRC = crcTable();
function crc32(...parts) {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC[(c ^ p[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length), v = new DataView(out.buffer), t = new TextEncoder().encode(type);
  v.setUint32(0, data.length); out.set(t, 4); out.set(data, 8); v.setUint32(8 + data.length, crc32(t, data));
  return out;
}

async function png(pixels, w, h) { // 8-bit greyscale
  const raw = new Uint8Array((w + 1) * h); // each row starts with filter type 0
  for (let y = 0; y < h; y++) raw.set(pixels.subarray(y * w, (y + 1) * w), y * (w + 1) + 1);
  const idat = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
  const ihdr = new Uint8Array(13), v = new DataView(ihdr.buffer);
  v.setUint32(0, w); v.setUint32(4, h); ihdr[8] = 8; // bit depth 8, colour type 0 (grey)
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// strokes: [{ c, w, p: [x, y, x, y, …] }] → { png: Uint8Array, width, height }
// `context` strokes (what is already on the ground) are drawn dim underneath; `frame` fixes the area
// shown (otherwise it fits everything).
export async function drawingToPng(strokes, { context = [], frame = null, maxSide = 640 } = {}) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  if (frame) ({ x0, y0, x1, y1 } = frame);
  else for (const s of [...strokes, ...context]) for (let i = 0; i < s.p.length; i += 2) {
    x0 = Math.min(x0, s.p[i]); x1 = Math.max(x1, s.p[i]); y0 = Math.min(y0, s.p[i + 1]); y1 = Math.max(y1, s.p[i + 1]);
  }
  const pad = frame ? 0 : 16, bw = Math.max(x1 - x0, 1), bh = Math.max(y1 - y0, 1);
  const k = Math.min((maxSide - 2 * pad) / bw, (maxSide - 2 * pad) / bh, 3); // fit, but never blow a tiny doodle up more than 3×
  const w = Math.max(64, Math.ceil(bw * k + 2 * pad)), h = Math.max(64, Math.ceil(bh * k + 2 * pad));
  const px = new Uint8Array(w * h).fill(BACKGROUND);

  const disc = (cx, cy, r, ink) => { // anti-aliased filled circle, drawn over what is there
    const ya = Math.max(0, Math.floor(cy - r - 1)), yb = Math.min(h - 1, Math.ceil(cy + r + 1));
    const xa = Math.max(0, Math.floor(cx - r - 1)), xb = Math.min(w - 1, Math.ceil(cx + r + 1));
    for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) {
      const a = Math.min(1, Math.max(0, r + .5 - Math.hypot(x + .5 - cx, y + .5 - cy)));
      if (a > 0) { const i = y * w + x; px[i] += (ink - px[i]) * a; }
    }
  };
  const lines = [...context.map(s => [s, CONTEXT_INK]), ...strokes.map(s => [s, INK[s.c] ?? 235])]; // the new strokes last, on top
  for (const [s, ink] of lines) {
    const r = Math.max(1.3, s.w * Math.min(k, 1.4) / 2);
    const X = i => (s.p[i] - x0) * k + pad, Y = i => (s.p[i + 1] - y0) * k + pad;
    disc(X(0), Y(0), r, ink);
    for (let i = 2; i < s.p.length; i += 2) {
      const ax = X(i - 2), ay = Y(i - 2), bx = X(i), by = Y(i);
      if ((ax < -r && bx < -r) || (ax > w + r && bx > w + r) || (ay < -r && by < -r) || (ay > h + r && by > h + r)) continue; // off the picture
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, by - ay) / (r * .9)));
      for (let j = 1; j <= n; j++) disc(ax + (bx - ax) * j / n, ay + (by - ay) * j / n, r, ink);
    }
  }
  return { png: await png(px, w, h), width: w, height: h };
}

export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
