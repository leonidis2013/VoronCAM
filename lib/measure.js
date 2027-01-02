/*
 * Measures printed plastic in a nozzle camera picture. Plain image measurements, no AI, so the same
 * picture always gives the same number. The numbers are for comparing samples with each other.
 */
'use strict';
const { ff, turn } = require('./image');

/** An upright gray picture, 960 wide unless asked otherwise. */
async function load(jpeg, cam, W = 960) {
  const g = await ff(['-f', 'mjpeg', '-i', 'pipe:0', '-frames:v', '1', '-vf', [...turn(cam || {}), 'scale=' + W + ':-2:flags=area', 'format=gray'].join(','), '-f', 'rawvideo', 'pipe:1'], jpeg);
  return { g, w: W, h: Math.floor(g.length / W) };
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const std = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : 0; };
function at(p, x, y) {
  x = Math.max(0, Math.min(p.w - 1.001, x)); y = Math.max(0, Math.min(p.h - 1.001, y));
  const i = Math.floor(x), j = Math.floor(y), a = x - i, b = y - j, k = j * p.w + i, g = p.g;
  return (g[k] * (1 - a) + g[k + 1] * a) * (1 - b) + (g[k + p.w] * (1 - a) + g[k + p.w + 1] * a) * b;
}
/** Which way the lines run in an area, and how clearly: 1 is perfectly parallel lines, 0 is a jumble. */
function direction(p, x0, y0, x1, y1) {
  let xx = 0, yy = 0, xy = 0, n = 0; const { g, w } = p;
  x0 = Math.max(2, Math.round(x0)); y0 = Math.max(2, Math.round(y0)); x1 = Math.min(w - 3, Math.round(x1)); y1 = Math.min(p.h - 3, Math.round(y1));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = y * w + x, a = g[i + 1] + g[i + 2] - g[i - 1] - g[i - 2], b = g[i + w] + g[i + 2 * w] - g[i - w] - g[i - 2 * w];
    xx += a * a; yy += b * b; xy += a * b; n++;
  }
  if (!n) return { angle: 0, clear: 0, energy: 0 };
  return { angle: 0.5 * Math.atan2(2 * xy, xx - yy) + Math.PI / 2, clear: Math.hypot(xx - yy, 2 * xy) / (xx + yy + 1e-9), energy: (xx + yy) / n };
}
/** The area around a spot, turned so that the lines run along s. */
function strip(p, spot, half, across) {
  const cx = spot[0] * p.w, cy = spot[1] * p.h, d = direction(p, cx - half, cy - across, cx + half, cy + across), c = Math.cos(d.angle), s = Math.sin(d.angle), rows = [];
  for (let a = -half; a <= half; a += 2) { const r = []; for (let n = -across; n <= across; n++) r.push((at(p, cx + a * c - n * s, cy + a * s + n * c) + at(p, cx + (a + 1) * c - n * s, cy + (a + 1) * s + n * c)) / 2); rows.push(r); }
  return { rows, dir: d };
}
/**
 * How much the width of one line changes along its length. The slow, steady change that perspective
 * causes is taken out first. swing: 0.3 means the widest place is 30% of the line wider than the thinnest.
 */
function line(p, spot, scale) {
  const px = scale || 50, reach = Math.min(6 * px, spot[0] * p.w - 8, (1 - spot[0]) * p.w - 8, 420), { rows } = strip(p, spot, Math.max(100, reach), Math.round(Math.max(45, Math.min(90, px * 1.2)))), N = rows[0].length, mid = (N - 1) / 2;
  const smooth = rows.map((_, i) => { const o = new Array(N).fill(0); let k = 0; for (let j = Math.max(0, i - 3); j <= Math.min(rows.length - 1, i + 3); j++) { k++; for (let n = 0; n < N; n++) o[n] += rows[j][n]; } return o.map((v) => v / k); });
  const avg = Array.from({ length: N }, (_, n) => mean(smooth.map((r) => r[n]))), base = median(avg);
  // the line is the strongest bump, lighter or darker than the bed, near the marked spot
  let peak = -1, best = 0; for (let n = 8; n < N - 8; n++) { const v = Math.abs((avg[n - 1] + avg[n] + avg[n + 1]) / 3 - base) * (1 - Math.abs(n - mid) / N); if (v > best) { best = v; peak = n; } }
  const sign = Math.sign(avg[peak] - base);
  if (peak < 0 || best < 6) return { ok: false, why: 'The line does not stand out from the bed' };
  const w = [], pos = []; let c = peak;
  // start in the middle of the picture and follow the line both ways
  const follow = (i, from) => {
    const r = smooth[i]; let q = from, top = -1e9; for (let n = Math.max(3, from - 5); n <= Math.min(N - 4, from + 5); n++) { const v = sign * (r[n] - base); if (v > top) { top = v; q = n; } }
    if (top < best * 0.4) return null;
    const lo = Math.max(0, Math.round(q) - 60), hi = Math.min(N - 1, Math.round(q) + 60), local = median(r.slice(lo, hi + 1).filter((v) => sign * (v - base) < top * 0.35)) || base, cut = local + (r[q] - local) / 2;
    const edge = (step) => { for (let n = q; n > 0 && n < N - 1; n += step) if (sign * (r[n + step] - cut) < 0) return n + step * ((r[n] - cut) / (r[n] - r[n + step])); return null; };
    const a = edge(-1), b = edge(1); if (a === null || b === null) return null;
    return { width: b - a, at: Math.round((a + b) / 2) };
  };
  const m = Math.floor(rows.length / 2);
  for (const step of [1, -1]) { let q = c; for (let i = step > 0 ? m : m - 1; i >= 0 && i < rows.length; i += step) { const f = follow(i, q); if (f) { q = f.at; w.push(f.width); pos.push(i); } } }
  if (w.length < rows.length * 0.6) return { ok: false, why: 'The line could not be followed' };
  const med = median(w), good = pos.map((x, i) => [x, w[i]]).filter((q) => q[1] > med * 0.4 && q[1] < med * 2.2).sort((a, b) => a[0] - b[0]);
  if (good.length < rows.length * 0.55) return { ok: false, why: 'The line could not be followed' };
  // straight-line fit, then the change that is left, smoothed over a tenth of the length
  const mx = mean(good.map((q) => q[0])), my = mean(good.map((q) => q[1])), k = good.reduce((a, q) => a + (q[0] - mx) * (q[1] - my), 0) / good.reduce((a, q) => a + (q[0] - mx) ** 2, 1e-9);
  const rest = good.map((q) => (q[1] - my - k * (q[0] - mx)) / my), L = Math.max(3, Math.round(good.length / 10)), sm = []; for (let i = 0; i + L <= rest.length; i++) sm.push(mean(rest.slice(i, i + L)));
  return { ok: true, score: Math.max(...sm) - Math.min(...sm), width: my };
}
/** How strongly the lines of a filled area stand out: gaps and ridges both raise it, a closed smooth surface lowers it. */
function surface(p, spot, scale) {
  const px = scale || 50, { rows, dir } = strip(p, spot, Math.max(60, Math.min(200, px * 2.6)), Math.max(50, Math.min(140, px * 2))), N = rows[0].length;
  const light = mean(rows.map(mean)); if (light < 8) return { ok: false, why: 'Too dark to judge' };
  const prof = Array.from({ length: N }, (_, n) => mean(rows.map((r) => r[n]))), R = Math.max(6, Math.round(px * 0.31)), hp = []; for (let n = R; n < N - R; n++) hp.push(prof[n] - mean(prof.slice(n - R, n + R + 1)));
  return { ok: true, score: std(hp) / light, clear: dir.clear };
}
/** Thin strands between two posts: how much of the area is a thin bright or dark thread. */
function strings(p, spot) {
  const cx = Math.round(spot[0] * p.w), cy = Math.round(spot[1] * p.h), x0 = Math.max(10, cx - 90), x1 = Math.min(p.w - 11, cx + 90), y0 = Math.max(10, cy - 60), y1 = Math.min(p.h - 11, cy + 60), g = p.g, w = p.w; let n = 0, hit = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = y * w + x, v = (g[i] + g[i - 1] + g[i + 1]) / 3, u = (g[i - 8 * w] + g[i - 7 * w]) / 2, d = (g[i + 8 * w] + g[i + 7 * w]) / 2; n++; if (v - Math.max(u, d) > 9) hit++; }
  return n ? { ok: true, score: hit / n } : { ok: false, why: 'The spot is outside the picture' };
}
/**
 * A bridge seen from above: where its front edge is in the picture, and how much its strands wander.
 * The toolhead stops at the same height over every sample, so an edge that is lower in the picture has sagged.
 */
function bridge(p, spot, scale) {
  const px = scale || 50, half = Math.min(4 * px, spot[0] * p.w - 8, (1 - spot[0]) * p.w - 8), across = Math.round(Math.min(5 * px, (1 - spot[1]) * p.h - 4)); if (across < px) return { ok: false, why: 'The camera is aimed too low in the picture for this test' };
  const { rows, dir } = strip(p, spot, half, across); if (Math.cos(dir.angle) < 0) rows.forEach((r) => r.reverse());
  const prof = Array.from({ length: 2 * across + 1 }, (_, n) => mean(rows.map((r) => r[n]))), on = median(prof.slice(across - Math.round(px / 2), across + Math.round(px / 2))), off = Math.min(...prof.slice(across));
  if (on - off < 10) return { ok: false, why: 'The bridge does not stand out from the background' };
  const cut = (on + off) / 2; let e = across; while (e < prof.length - 1 && mean(prof.slice(e, e + 6)) > cut) e++; if (e >= prof.length - 2) return { ok: false, why: 'The front edge is outside the picture' };
  const w = []; for (let n = across - Math.round(px); n < Math.min(e - 4, across + Math.round(px)); n++) { const c = rows.map((r) => r[n]), s = []; for (let i = 0; i + 5 <= c.length; i += 5) s.push(mean(c.slice(i, i + 5))); w.push(std(s)); }
  return { ok: true, edge: (e - across) / px, wander: mean(w) / Math.max(20, on) };
}
/** Sag (against the straightest sample) and wander together. Lower is better. */
function bridges(list) { const top = Math.min(...list.filter((x) => x.ok).map((x) => x.edge)); return list.map((x) => (x.ok ? { ok: true, score: Math.max(0, x.edge - top) / 0.5 + x.wander / 0.15 } : x)); }
/** Line evenness of any nozzle picture taken while printing, 0 to 100. Needs enough structure to say something. */
function even(p, below) {
  const top = Math.round((below || 0.45) * p.h), S = 80, v = [];
  for (let y = top; y + S < p.h; y += S / 2) for (let x = 0; x + S < p.w; x += S / 2) { const d = direction(p, x, y, x + S, y + S); if (d.energy > 60) v.push(d.clear); }
  return v.length < 12 ? null : Math.round(median(v) * 100);
}
/** Where a small area of picture a is found in picture b, in pixels, and how sure that is (-1 to 1). */
function shift(a, b, spot, size = 36, reach = 200) {
  const cx = Math.round(spot[0] * a.w), cy = Math.round(spot[1] * a.h), T = []; for (let y = -size; y <= size; y += 3) for (let x = -size; x <= size; x += 3) T.push([x, y, at(a, cx + x, cy + y)]);
  const mt = mean(T.map((t) => t[2])), st = Math.sqrt(T.reduce((q, t) => q + (t[2] - mt) ** 2, 1e-6)); let best = { dx: 0, dy: 0, like: -1 };
  const like = (dx, dy) => { if (cx + dx < size || cx + dx > b.w - size - 1 || cy + dy < size || cy + dy > b.h - size - 1) return -1; let s = 0, sab = 0, sbb = 0; for (const t of T) s += b.g[(cy + dy + t[1]) * b.w + cx + dx + t[0]]; const mb = s / T.length; for (const t of T) { const v = b.g[(cy + dy + t[1]) * b.w + cx + dx + t[0]] - mb; sab += (t[2] - mt) * v; sbb += v * v; } return sab / (st * Math.sqrt(sbb + 1e-6)); };
  for (let dy = -reach; dy <= reach; dy += 4) for (let dx = -reach; dx <= reach; dx += 4) { const v = like(dx, dy); if (v > best.like) best = { dx, dy, like: v }; }
  const c = best; for (let dy = c.dy - 3; dy <= c.dy + 3; dy++) for (let dx = c.dx - 3; dx <= c.dx + 3; dx++) { const v = like(dx, dy); if (v > best.like) best = { dx, dy, like: v }; }
  return best;
}
/** How sharp the picture is around a spot. */
function sharp(p, spot, r = 120) { const x = spot[0] * p.w, y = spot[1] * p.h; return direction(p, x - r, y - r, x + r, y + r).energy; }

/**
 * Which sample is best (lowest score), and how sure that is. Neighbors are averaged in, because the real
 * curve is smooth and a single odd picture should not win.
 */
function rank(samples) {
  const s = samples.map((x, i) => ({ i, v: x.score })).filter((x) => x.v != null && Number.isFinite(x.v)); if (s.length < 3) return { best: null, sure: 'none', text: 'Too few samples could be measured. Look at the pictures and choose yourself.' };
  const near = s.map((x, k) => ({ i: x.i, v: (x.v * 2 + (s[k - 1] ? s[k - 1].v : x.v) + (s[k + 1] ? s[k + 1].v : x.v)) / 4 })), o = [...near].sort((a, b) => a.v - b.v), b = o[0], mid = median(near.map((x) => x.v)), edge = b.i === s[0].i || b.i === s[s.length - 1].i;
  const gap = mid > 0 ? 1 - b.v / mid : 0;
  if (gap < 0.12) return { best: b.i, sure: 'low', text: 'Too close to call. Trust your own eyes more than this suggestion.' };
  if (edge) return { best: b.i, sure: 'edge', text: 'The best one is at the end of the range, so the real best may lie beyond it. Test again with a range around it.' };
  return { best: b.i, sure: gap > 0.35 ? 'high' : 'medium', text: gap > 0.35 ? 'A clear winner.' : 'Likely the best. Compare it with its neighbors before you use it.' };
}
/** Retraction: the smallest value that leaves (almost) no threads. More than that only wears the filament. */
function rankThreads(samples) {
  const s = samples.map((x, i) => ({ i, v: x.score })).filter((x) => x.v != null); if (s.length < 3) return rank([]);
  const lo = Math.min(...s.map((x) => x.v)), hi = Math.max(...s.map((x) => x.v)); if (hi - lo < 0.02) return { best: null, sure: 'none', text: 'All samples look about the same, so there is nothing to gain here. Keep the value you have.' };
  const b = s.find((x, k) => s.slice(k).every((y) => y.v <= lo + (hi - lo) * 0.18));
  if (!b || b.i === s[s.length - 1].i) return { best: s[s.length - 1].i, sure: 'edge', text: 'Threads until the last sample. Test again with higher values, and check that the filament is dry.' };
  return { best: b.i, sure: hi - lo > 0.06 ? 'high' : 'medium', text: b.i === s[0].i ? 'Already clean at the smallest value.' : 'The smallest value without threads.' };
}
/** Temperature: threads and surface together. Each sample has one picture of both, in this order. Lower is better. */
function heats(list, views) {
  const low = Math.min(...list.filter((x, k) => x.ok && views[k].kind === 'surface').map((x) => x.score));
  return list.map((x, k) => (!x.ok ? x : Object.assign({}, x, { score: views[k].kind === 'threads' ? x.score / 0.06 : (x.score - low) / 0.04 })));
}
/** The hottest one that is about as clean as the cleanest, because heat makes layers stick. Pictures cannot show strength. */
function rankHeat(samples) {
  const s = samples.map((x, i) => ({ i, v: x.score })).filter((x) => x.v != null); if (s.length < 3) return rank([]);
  const lo = Math.min(...s.map((x) => x.v)), hi = Math.max(...s.map((x) => x.v)), bend = ' Then break the samples by hand: the layers must not come apart easily.';
  if (hi - lo < 0.25) return { best: null, sure: 'none', text: 'All samples look about as clean, so strength decides. Break them by hand and take the one that holds best.' };
  const ok = s.filter((x) => x.v <= lo + (hi - lo) * 0.2), b = ok.reduce((a, x) => (samples[x.i].value > samples[a.i].value ? x : a)), end = b.i === s[0].i || b.i === s[s.length - 1].i;
  return { best: b.i, sure: end ? 'edge' : 'medium', text: (end ? 'The best one is at the end of the range, so test again with a range around it.' : 'The hottest sample that is still clean.') + bend };
}
/** Cooling: the smallest value from which the surface stays about as good as the best. More fan makes weaker layers, more time slower prints. */
function rankFirst(samples, what) {
  const s = samples.map((x, i) => ({ i, v: x.score })).filter((x) => x.v != null); if (s.length < 3) return rank([]);
  const lo = Math.min(...s.map((x) => x.v)), hi = Math.max(...s.map((x) => x.v)), fan = what === 'fan'; if (hi - lo < Math.max(0.004, lo * 0.3)) return { best: null, sure: 'none', text: 'All samples look about the same, so the ' + (fan ? 'least fan that you tested is enough for a small part. Less fan makes stronger layers.' : 'shortest time that you tested is enough. Shorter means faster prints.') };
  const ok = (v, f) => v <= lo + (hi - lo) * f, k = s.findIndex((x, n) => ok(x.v, 0.25) && s.slice(n + 1).every((y) => ok(y.v, 0.6)));
  if (k < 0) return rank(samples); if (k === s.length - 1) return { best: s[k].i, sure: 'edge', text: 'Only the last sample is clean, so ' + (fan ? 'more fan may be better still. At 100 % a longer layer time has to help.' : 'an even longer time may be better.') };
  return { best: s[k].i, sure: hi > lo * 2 ? 'high' : 'medium', text: 'The ' + (fan ? 'least fan' : 'shortest time') + ' that gives a clean top.' + (fan ? ' Then break the samples by hand: too much fan makes layers come apart.' : '') };
}
/** Max volumetric speed: the last sample before gaps begin. */
function rankMelt(samples) {
  const s = samples.map((x, i) => ({ i, v: x.score })).filter((x) => x.v != null); if (s.length < 3) return rank([]);
  const slow = median(s.slice(0, Math.max(3, Math.ceil(s.length / 3))).map((x) => x.v)), hi = Math.max(...s.map((x) => x.v)); if (hi < slow * 1.5 + 0.004) return { best: s[s.length - 1].i, sure: 'edge', text: 'All samples are closed, so the limit is higher than this. Test again with higher values.' };
  const cut = slow + Math.max(0.003, (hi - slow) * 0.25); let b = -1; for (const [k, x] of s.entries()) { if (x.v > cut) break; b = k; }
  if (b < 1) return { best: b < 0 ? null : s[b].i, sure: b < 0 ? 'none' : 'edge', text: 'Gaps from the start. Test again with lower values, and check the temperature.' };
  return { best: s[b].i, sure: hi > slow * 2.5 ? 'high' : 'medium', text: 'The last sample without gaps. The library keeps 15 % less, because a real print asks more of the hotend than a strip does.' };
}
module.exports = { heats, rankHeat, rankFirst, rankMelt, load, line, surface, strings, bridge, bridges, even, sharp, shift, direction, rank, rankThreads, median };
