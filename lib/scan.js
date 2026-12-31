/*
 * Finds the odd places of a finished first layer in the live nozzle picture, fast enough to keep up with
 * the sweep. It does not know what is wrong. It cuts every picture into small patches and looks for
 * patches that have no twin anywhere else on this layer: lines, corners and crossings that are fine come
 * back many times, a loose strand or a lump does not. So light, filament color and bed do not matter.
 * The vision AI then decides about those places.
 */
'use strict';
const { load, median } = require('./measure');
const W = 480, S = 32, BINS = 8, DIM = 4 * (BINS + 1);

/** The patches below the nozzle, each as a short list of numbers: which way the lines run in its four corners, how strongly, and how light it is. */
function patches(p) {
  const { g, w, h } = p, top = Math.round(0.52 * h), C = S / 2, cw = Math.floor(w / C), ch = Math.floor((h - top - 2) / C), cells = new Float32Array(cw * ch * (BINS + 1)); let light = 0, n = 0;
  for (let y = top; y < h; y += 3) for (let x = 0; x < w; x += 3) { light += g[y * w + x]; n++; } light = light / n + 12;
  for (let cy = 0; cy < ch; cy++) for (let cx = 0; cx < cw; cx++) {
    const o = (cy * cw + cx) * (BINS + 1); let sum = 0;
    for (let y = top + 1 + cy * C; y < top + 1 + (cy + 1) * C; y++) for (let x = Math.max(1, cx * C); x < Math.min(w - 1, (cx + 1) * C); x++) {
      const i = y * w + x, a = g[i + 1] - g[i - 1], b = g[i + w] - g[i - w], m = Math.sqrt(a * a + b * b); sum += g[i]; if (m < 7) continue;
      const q = (Math.atan2(b, a) / Math.PI + 1) * BINS % BINS, k = Math.floor(q), f = q - k; cells[o + k] += m * (1 - f); cells[o + (k + 1) % BINS] += m * f;
    }
    for (let k = 0; k < BINS; k++) cells[o + k] = Math.sqrt(cells[o + k] / (C * C) / light * 3); cells[o + BINS] = sum / (C * C) / light * 0.6;
  }
  const out = [];
  for (let cy = 0; cy + 1 < ch; cy++) for (let cx = 0; cx + 1 < cw; cx++) {
    const x = (cx + 1) * C, y = top + 1 + (cy + 1) * C; if (y < 0.68 * h && x > 0.38 * w && x < 0.64 * w) continue; // the nozzle, and what may hang from it
    const v = new Float32Array(DIM); [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([i, j], k) => { const s = ((cy + j) * cw + cx + i) * (BINS + 1); for (let b = 0; b <= BINS; b++) v[k * (BINS + 1) + b] = cells[s + b]; });
    out.push({ v, x: x / w, y: y / h });
  }
  return out;
}

/** Remembers the patches of a layer and says how lonely those of one picture are. */
class Layer {
  constructor(keep = 12, near = 25) { this.keep = keep; this.near = near; this.shots = []; }
  /** at: where the picture was taken, in mm. Returns the shot, with everything needed to judge it now or later. */
  add(at, p) {
    const s = { x: at.x, y: at.y, list: patches(p) }, n = s.list.length; s.some = Array.from({ length: Math.min(n, this.keep) }, (_, i) => s.list[Math.floor((i + ((this.shots.length * 0.618) % 1)) * n / this.keep)].v);
    this.shots.push(s); return s;
  }
  /** Mean distance of the loneliest patches to their nearest twins elsewhere, and the loneliest spot in the picture. */
  lonely(s) {
    const bank = []; for (const o of this.shots) if (o !== s && Math.hypot(o.x - s.x, o.y - s.y) > this.near) bank.push(...o.some); if (bank.length < 150) return null;
    const step = Math.max(1, Math.floor(bank.length / 2500)), d = s.list.map((q) => { let a = 1e9, b = 1e9; for (let i = 0; i < bank.length; i += step) { const o = bank[i]; let e = 0; for (let k = 0; k < DIM && e < b; k++) { const z = q.v[k] - o[k]; e += z * z; } if (e < a) { b = a; a = e; } else if (e < b) b = e; } return Math.sqrt((a + b) / 2); });
    const o = d.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).slice(0, 4); return { v: o.reduce((a, q) => a + q[0], 0) / o.length, spot: [s.list[o[0][1]].x, s.list[o[0][1]].y] };
  }
}
/** How far one value lies above the usual ones, in normal differences. */
function above(v, all) { if (all.length < 15) return 0; const m = median(all), d = 1.48 * median(all.map((x) => Math.abs(x - m))); return +((v - m) / Math.max(0.06 * m, d, 1e-6)).toFixed(2); }
const ODD = 4;
/** The oddest places, at least gap mm apart. */
function pick(shots, max, gap = 12) {
  const out = []; for (const s of shots.filter((x) => x.odd >= ODD).sort((a, b) => b.odd - a.odd)) { if (out.length >= max) break; if (!out.some((o) => Math.hypot(o.x - s.x, o.y - s.y) < gap)) out.push(s); } return out;
}
const read = (jpeg, cam) => load(jpeg, cam, W);
module.exports = { Layer, patches, above, pick, read, ODD };
