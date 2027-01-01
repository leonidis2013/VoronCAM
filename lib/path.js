/*
 * The shortest way for the nozzle camera over a finished first layer. The slicer's outline of a part says
 * nothing about holes in it, and a grid as big as the bed is mostly holes. So the lines of layer 1 are read
 * from the G-code, and only those places are passed slowly.
 */
'use strict';
const SKIP = /^(skirt|prime tower|wipe tower|custom)/i;

/** Reads G-code piece by piece until the scan of layer 1 is called. Marks every millimeter that gets plastic. */
class Reader {
  constructor(bedX, bedY) { this.w = Math.ceil(bedX) + 1; this.h = Math.ceil(bedY) + 1; this.map = new Uint8Array(this.w * this.h); this.rest = ''; this.done = false; this.n = 0; Object.assign(this, { x: 0, y: 0, e: 0, abs: true, absE: true, on: false }); }
  /** Returns true when layer 1 is complete. */
  push(text) { const l = (this.rest + text).split('\n'); this.rest = l.pop(); for (const s of l) { if (this.done) break; this.line(s); } return this.done; }
  mark(x, y) { const i = Math.round(x), j = Math.round(y); if (i >= 0 && j >= 0 && i < this.w && j < this.h && !this.map[j * this.w + i]) { this.map[j * this.w + i] = 1; this.n++; } }
  line(s) {
    const t = /^;\s*(?:TYPE|FEATURE):\s*(.*)/.exec(s); if (t) { this.on = !SKIP.test(t[1]); return; }
    const c = /^_VORONCAM_SCAN\b.*CURRENT_LAYER=(\d+)/i.exec(s); if (c) { if (+c[1] === 2) this.done = true; return; }
    const g = /^([GM])(\d+)(?=[\s;]|$)/.exec(s); if (!g) return; const k = g[1] + +g[2];
    if (k === 'G90') this.abs = this.absE = true; else if (k === 'G91') this.abs = this.absE = false; else if (k === 'M82') this.absE = true; else if (k === 'M83') this.absE = false;
    if (!/^G(0|1|2|3|92)$/.test(k)) return; const v = {}; for (const m of s.split(';')[0].matchAll(/([XYEIJ])(-?\d*\.?\d+)/g)) v[m[1]] = +m[2];
    if (k === 'G92') { if ('E' in v) this.e = v.E; return; }
    const x = v.X == null ? this.x : this.abs ? v.X : this.x + v.X, y = v.Y == null ? this.y : this.abs ? v.Y : this.y + v.Y, de = v.E == null ? 0 : this.absE ? v.E - this.e : v.E; if (v.E != null) this.e = this.absE ? v.E : this.e + v.E;
    if (this.on && de > 0 && (x !== this.x || y !== this.y || k === 'G2' || k === 'G3')) {
      if (k === 'G2' || k === 'G3') {
        const cx = this.x + (v.I || 0), cy = this.y + (v.J || 0), r = Math.hypot(this.x - cx, this.y - cy), a = Math.atan2(this.y - cy, this.x - cx); let d = Math.atan2(y - cy, x - cx) - a; if (k === 'G2' && d >= -1e-6) d -= 2 * Math.PI; if (k === 'G3' && d <= 1e-6) d += 2 * Math.PI;
        const n = Math.min(5000, Math.max(1, Math.ceil(Math.abs(d) * r / 0.7))); for (let i = 0; i <= n; i++) this.mark(cx + r * Math.cos(a + d * i / n), cy + r * Math.sin(a + d * i / n));
      } else { const n = Math.min(5000, Math.max(1, Math.ceil(Math.hypot(x - this.x, y - this.y) / 0.7))); for (let i = 0; i <= n; i++) this.mark(this.x + (x - this.x) * i / n, this.y + (y - this.y) * i / n); }
    }
    this.x = x; this.y = y;
  }
}

/** Groups of plastic with more than a few millimeters of empty bed between them. */
function groups({ map, w, h }, C = 5) {
  const W = Math.ceil(w / C), H = Math.ceil(h / C), cells = new Map(); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (map[y * w + x]) { const k = Math.floor(y / C) * W + Math.floor(x / C); let l = cells.get(k); if (!l) cells.set(k, l = []); l.push([x, y]); }
  const out = []; for (const k0 of [...cells.keys()]) { if (!cells.has(k0)) continue; const todo = [k0], got = []; got.push(...cells.get(k0)); cells.delete(k0); while (todo.length) { const k = todo.pop(), cx = k % W, cy = (k - cx) / W; for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const a = cx + i, b = cy + j, q = b * W + a; if (a < 0 || b < 0 || a >= W || b >= H || !cells.has(q)) continue; for (const p of cells.get(q)) got.push(p); cells.delete(q); todo.push(q); } } out.push(got); }
  return out;
}
const JOIN = 8, LEAST = 10; // long enough for a sharp picture after a jump
/** Passes over one group for bands of this height, starting at y0. Each pass: [y, from x, to x]. */
function bands(cells, y0, step, w) {
  const B = new Map(); for (const [x, y] of cells) { const k = Math.floor((y - y0) / step); let b = B.get(k); if (!b) B.set(k, b = { lo: new Int16Array(w).fill(32767), hi: new Int16Array(w).fill(-1) }); if (y < b.lo[x]) b.lo[x] = y; if (y > b.hi[x]) b.hi[x] = y; }
  const out = [];
  for (const b of B.values()) { let r = null; const end = () => { if (r) out.push([(r[2] + r[3]) / 2, r[0], r[1]]); }; for (let x = 0; x < w; x++) { if (b.hi[x] < 0) continue; if (r && x - r[1] <= JOIN) { r[1] = x; r[2] = Math.min(r[2], b.lo[x]); r[3] = Math.max(r[3], b.hi[x]); } else { end(); r = [x, x, b.lo[x], b.hi[x]]; } } end(); }
  return out;
}
/** The whole way: [[y, from x, to x], ...] in driving order, or null when the lines are not known. */
function plan(reader, { speed, step }, from = [0, reader.h]) {
  if (!reader.done || !reader.n) return null; const all = [];
  for (const g of groups(reader)) {
    const y0 = g.reduce((a, c) => Math.min(a, c[1]), 1e9); let best = null;
    // a little lower bands, or starting a little earlier, often fit a pattern much better
    for (let s = Math.max(4, step - 1); s >= Math.max(4, step * 0.7); s--) for (let o = 0; o < s; o += 2) { const l = bands(g, y0 - o, s, reader.w), cost = l.reduce((a, p) => a + Math.max(LEAST, p[2] - p[1]) / speed + 0.3, 0); if (!best || cost < best.cost) best = { l, cost }; }
    all.push(...best.l);
  }
  for (const p of all) { const more = Math.max(0, LEAST - (p[2] - p[1])) / 2; p[1] -= more; p[2] += more; }
  if (all.length > 500) return null; const out = []; let [x, y] = from;
  while (all.length) { let b = 0, bd = 1e9, turn = false; all.forEach((p, i) => { const a = Math.hypot(p[1] - x, p[0] - y), c = Math.hypot(p[2] - x, p[0] - y), d = Math.min(a, c); if (d < bd) { bd = d; b = i; turn = c < a; } }); const p = all.splice(b, 1)[0]; out.push(turn ? [p[0], p[2], p[1]] : p); y = p[0]; x = turn ? p[1] : p[2]; }
  return out;
}
/** Millimeters looked at, and about how many seconds that takes. */
function size(l, speed, travel = 100) { let mm = 0, s = 0, at = null; for (const p of l) { mm += Math.abs(p[2] - p[1]); s += Math.abs(p[2] - p[1]) / speed; if (at) s += Math.hypot(p[1] - at[0], p[0] - at[1]) / travel; at = [p[2], p[0]]; } return { mm: Math.round(mm), s: Math.round(s) }; }
module.exports = { Reader, plan, size };
