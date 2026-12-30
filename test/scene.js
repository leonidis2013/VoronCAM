/* Simulated nozzle camera pictures with a known right answer: perspective, noise, a rough bed and uneven light. */
'use strict';
const W = 960, HT = 540;
function rand(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }
/** height(u, v) in mm gives brightness 0..1 of the plastic, or null for the bed. u runs across the picture, v away from the camera. */
function render(scene, { seed = 1, noise = 7, px = 55, spot = [0.5, 0.62], tilt = 0.09, bed = 62 } = {}) {
  const r = rand(seed), g = Buffer.alloc(W * HT), lum = Array.from({ length: 40 * 70 }, () => r());
  for (let y = 0; y < HT; y++) for (let x = 0; x < W; x++) {
    const a = x - spot[0] * W, b0 = y - spot[1] * HT, k = 1 + b0 / 900, b = b0 - a * tilt, u = a / (px * k), v = -b / (px * k * 0.72);
    const rough = lum[(Math.floor(y / 14) % 40) * 70 + Math.floor(x / 14) % 70] * 14, light = 1 - Math.abs(a) / 2400;
    let q = scene(u, v); q = q === null ? bed + rough : 70 + 130 * q; if (y < 170 && Math.abs(a) < 150) q = 190 * (0.6 + 0.4 * Math.abs(Math.sin(x / 5)));
    g[y * W + x] = Math.max(0, Math.min(255, q * light + (r() + r() + r() - 1.5) * noise * 2));
  }
  return { g, w: W, h: HT };
}
/** off: how far the pressure advance is from the right value, -1 to 1 */
const paLine = (off, end) => (u, v) => { const t = u + 0.5, w = 0.45 * (1 + (end ? 1 : -1) * off * 0.55 * (t > 0 ? Math.exp(-t / 1.6) : Math.exp(t / 0.5))); return Math.abs(v) < w / 2 ? 0.45 + 0.5 * Math.cos(v / w * Math.PI) : null; };
/** off: too little (minus) or too much plastic */
const patch = (off) => (u, v) => { const p = 0.407, f = ((v / p) % 1 + 1) % 1 - 0.5; const gap = Math.max(0, -off) * 0.5, ridge = Math.max(0, off) * 0.5; return 0.5 + 0.03 * Math.cos(f * 2 * Math.PI) - (Math.abs(f) > 0.5 - 0.16 ? gap : 0) + (Math.abs(f) > 0.5 - 0.12 ? ridge : 0); };
const threads = (n, seed) => { const r = rand(seed), l = Array.from({ length: n }, () => [r() * 3 - 1.5, (r() - 0.5) * 0.3]); return (u, v) => { for (const [b, s] of l) if (Math.abs(v - b - s * u - 0.05 * Math.sin(u * 2)) < 0.035) return 0.75; return null; }; };
/** off: how badly the bridge hangs, 0 is straight. The far side of the picture is the dark bed below. */
const span = (off, seed) => { const r = rand(seed), wob = Array.from({ length: 14 }, () => [(r() - 0.5) * off, r() * 6]); return (u, v) => { const drop = Math.abs(off) * 0.9 * (1 - (u / 12.5) ** 2), y = v + drop, k = Math.floor(y / 0.407); if (y < -2.5 || y > 2.5) return -0.4; const [a, f] = wob[((k % 14) + 14) % 14], q = (((y + a * 0.25 * Math.sin(u * 1.3 + f)) / 0.407) % 1 + 1) % 1 - 0.5; return 0.45 + 0.2 * Math.cos(q * 2 * Math.PI) - (Math.abs(q) > 0.4 ? 0.12 : 0); }; };
module.exports = { span, render, paLine, patch, threads, rand };
