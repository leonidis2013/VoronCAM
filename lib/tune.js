/*
 * The tuning assistant. It writes a small test print, starts it when asked, follows the toolhead while it
 * parks over each sample, takes a sharp picture there, measures them and suggests the best one.
 * It never changes the printer's configuration.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const image = require('./image');
const M = require('./measure');
const { writeAtomic, readJson } = require('./store');
const Filaments = require('./filaments'), PrinterSteps = require('./printer-steps'), { explain } = require('./explain');

const AREA = Math.PI * 1.75 * 1.75 / 4, H = 0.2, WD = 0.45, R = (n, d = 3) => String(+n.toFixed(d));
const TESTS = {
  aim: { name: 'Aim the camera', about: 'Prints one small cross and takes 25 pictures from around it. You then tap the cross in the sharpest one, so VoronCAM knows where to look. Needed once, and again if the camera is moved.', minutes: 3, once: true },
  temp: { name: 'Temperature', about: 'Pairs of posts beside a small filled square, each at its own temperature, hottest first. Too hot leaves threads, too cold leaves a dull surface with gaps and weak parts.', unit: ' °C', from: 240, to: 270, step: 5, lim: [180, 300, 5], digits: 0, max: 9, minutes: 20, save: 'temp' },
  mvs: { name: 'Max volumetric speed', about: 'Wide strips, each printed faster. From some speed on the hotend cannot melt the plastic fast enough, and gaps appear.', unit: ' mm³/s', from: 8, to: 24, step: 2, lim: [2, 30, 0.5], digits: 1, max: 10, minutes: 8, save: 'mvs' },
  pa: { name: 'Pressure advance', save: 'pa', about: 'Lines that go from slow to fast to slow. With the right value they stay the same width.', unit: ' s', from: 0, to: 0.06, step: 0.006, lim: [0, 1, 0.001], digits: 4, max: 13, minutes: 4 },
  flow: { name: 'Flow', save: 'flow', about: 'Small filled squares, each with a little more plastic. Too little leaves gaps, too much leaves ridges. The range is a factor on your present flow ratio.', unit: ' ×', from: 0.92, to: 1.08, step: 0.02, lim: [0.8, 1.2, 0.005], digits: 3, max: 12, minutes: 12 },
  first: { name: 'First layer height', save: 'first', about: 'One-layer squares, each a little higher or lower. Too high leaves gaps, too low plows ridges.', unit: ' mm', from: -0.08, to: 0.08, step: 0.02, lim: [-0.1, 0.2, 0.01], digits: 3, max: 12, minutes: 5 },
  cfan: { name: 'Cooling: fan', save: 'cfan', group: 'cool', about: 'Small blocks of 8 mm, each printed alone with its own fan speed. That is as hard as cooling gets: every layer lands on the one before after a few seconds. Without enough fan the top gets soft and uneven.', unit: ' %', from: 0, to: 100, step: 20, lim: [0, 100, 5], digits: 0, max: 6, minutes: 19 },
  ltime: { name: 'Cooling: layer time', save: 'ltime', group: 'cool', about: 'The same small blocks with the fan speed you chose, each with more time for every layer. Small parts need time to harden before the next layer comes.', unit: ' s', from: 4, to: 20, step: 4, lim: [3, 40, 1], digits: 0, max: 6, minutes: 24 },
  retract: { name: 'Retraction', save: 'retract', about: 'Pairs of small posts. With enough retraction there are no threads between them.', unit: ' mm', from: 0.2, to: 1.2, step: 0.2, lim: [0, 6, 0.05], digits: 2, max: 8, minutes: 9 },
  bfan: { name: 'Bridging: fan', save: 'bfan', group: 'bridge', about: 'Bridges over a 25 mm gap, each with more fan. The fan freezes the plastic before it can sag.', unit: ' %', from: 0, to: 100, step: 20, lim: [0, 100, 5], digits: 0, max: 8, minutes: 10 },
  bspeed: { name: 'Bridging: speed', save: 'bspeed', group: 'bridge', about: 'Bridges over a 25 mm gap, each drawn faster. Too slow sags, too fast tears.', unit: ' mm/s', from: 10, to: 60, step: 10, lim: [5, 150, 1], digits: 0, max: 8, minutes: 10 },
  bflow: { name: 'Bridging: flow', save: 'bflow', group: 'bridge', about: 'Bridges over a 25 mm gap, each with more plastic. A little less than normal keeps the strands tight.', unit: ' ×', from: 0.7, to: 1.2, step: 0.1, lim: [0.4, 1.6, 0.02], digits: 2, max: 8, minutes: 10 },
  shrink: { name: 'Size and shrinkage', save: 'shrink', hand: true, fixed: true, about: 'One flat plus sign, 120 mm long in both directions. You measure it with a caliper. The long sides show how much the filament shrinks, the short ones whether the outline is too fat.', unit: ' %', from: 100, to: 100, step: 1, lim: [90, 105, 1], digits: 2, max: 1, minutes: 22 },
  gap: { name: 'Fit', save: 'gap', hand: true, about: 'A bar with six-sided holes, each a little wider, and one loose peg. You try the peg by hand. Shrinkage and outline correction from the library are already in it, so do those first.', unit: ' mm', from: 0.05, to: 0.3, step: 0.05, lim: [0, 0.6, 0.02], digits: 2, max: 8, minutes: 24 },
};
/** The plus sign of the size test, in mm, and what each caliper reading should be about. */
const SIZE = { long: 120, short: 20, ask: { xl: ['Length, left to right', 120], xs: ['Width of the arm that runs front to back', 20], yl: ['Length, front to back', 120], ys: ['Width of the arm that runs left to right', 20] } };
class TuneError extends Error {}
const no = (m) => { throw new TuneError(m); };

function values(test, o) {
  const t = TESTS[test]; if (test === 'aim') return [0]; if (t.fixed) return [100];
  const [lo, hi, min] = t.lim, a = Number(o.from), b = Number(o.to), s = Number(o.step);
  if (![a, b, s].every(Number.isFinite)) no('Enter the lowest value, the highest value and the step');
  if (a < lo || b > hi || b <= a) no('The range must be between ' + lo + ' and ' + hi + t.unit); if (s < min - 1e-9) no('The step must be at least ' + min + t.unit);
  const n = Math.floor((b - a) / s + 1e-6) + 1; if (n < 3) no('Choose at least 3 samples'); if (n > t.max) no('That is ' + n + ' samples. ' + t.max + ' is the most for this test, so use a bigger step.');
  return Array.from({ length: n }, (_, i) => +(a + i * s).toFixed(5));
}
/** o: temp, bed, flow, bedX, bedY, look, start, end, pa (the printer's present value). Returns { gcode, views, samples } */
function build(test, o) {
  const t = TESTS[test]; if (!t) no('Unknown test');
  const list = values(test, o); if (test === 'temp') o = Object.assign({}, o, { temp: Math.max(...list) }); // heats to the hottest one first
  const temp = Number(o.temp), bed = Number(o.bed), fl = Number(o.flow) || 1;
  if (!(temp >= 180 && temp <= 300)) no('The hotend must be between 180 and 300 °C'); if (!(bed >= 0 && bed <= 120)) no('The bed must be between 0 and 120 °C'); if (!(fl >= 0.7 && fl <= 1.3)) no('The flow ratio must be between 0.7 and 1.3');
  if (test !== 'aim' && !t.hand && !o.look) no('Aim the camera first');
  const own = test !== 'pa' && test !== 'aim' && o.paNow !== undefined && o.paNow !== null && o.paNow !== '', pa = Number(o.paNow); if (own && !(pa >= 0 && pa <= 1)) no('Pressure advance must be between 0 and 1 s');
  const num = (v, d, lo, hi, what) => { if (v === undefined || v === null || v === '') return d; const n = Number(v); if (!(n >= lo && n <= hi)) no(what); return n; };
  const RF = Math.round(num(o.rspeed, 35, 10, 100, 'The retraction speed must be between 10 and 100 mm/s') * 60), limit = num(o.mvs, 0, 1, 60, 'The max volumetric speed must be between 1 and 60 mm³/s');
  const cx = o.bedX / 2, cy = o.bedY / 2, body = [], samples = [], views = []; let z = 0, pulled = 0; const RL = num(o.retract, 0.8, 0, 6, 'The retraction must be between 0 and 6 mm');
  const FAN = Math.round(num(test === 'cfan' ? '' : o.cfan, 31, 0, 100, 'The part cooling fan must be between 0 and 100 %') * 2.55), LT = num(test === 'ltime' ? '' : o.ltime, 8, 1, 60, 'The minimum layer time must be between 1 and 60 s');
  const out = (s) => body.push(s), eOf = (len, w = WD, h = H, k = 1) => len * ((w - h) * h + Math.PI * h * h / 4) / AREA * fl * k;
  const pull = (r = RL) => { if (!pulled && r > 0) { out('G1 E-' + R(r) + ' F' + RF); pulled = r; } }, push = () => { if (pulled) { out('G1 E' + R(pulled) + ' F' + RF); pulled = 0; } };
  const go = (x, y, h) => { pull(); out('G1 Z' + R(Math.max(z, h) + 0.6) + ' F900'); out('G1 X' + R(x) + ' Y' + R(y) + ' F9000'); out('G1 Z' + R(h) + ' F900'); z = h; push(); };
  const draw = (x, y, e, f) => out('G1 X' + R(x) + ' Y' + R(y) + ' E' + R(e, 5) + ' F' + Math.round(f * 60));
  const pitch = (h) => WD - h * (1 - Math.PI / 4), melt = (v) => (limit ? Math.min(v, limit / (eOf(1) * AREA)) : v); // no test may ask for more plastic than the hotend can melt
  /** A filled square. h: layer height the plastic is meant for, at: nozzle height */
  const fill = (x, y, size, at, alongX, k, speed, h = H) => {
    const p = pitch(h), n = Math.max(2, Math.floor(size / p)), a = -size / 2, first = (i) => a + p * (i + 0.5); go(alongX ? x + a : x + first(0), alongX ? y + first(0) : y + a, at);
    for (let i = 0; i < n; i++) { const end = i % 2 ? a : -a, e = size * p * h / AREA * fl * k; alongX ? draw(x + end, y + first(i), e, speed) : draw(x + first(i), y + end, e, speed); if (i + 1 < n) { const e2 = p * p * h / AREA * fl * k; alongX ? draw(x + end, y + first(i + 1), e2, speed) : draw(x + first(i + 1), y + end, e2, speed); } }
  };
  const grid = (n, gap) => { const c = Math.ceil(Math.sqrt(n)), r = Math.ceil(n / c); return Array.from({ length: n }, (_, i) => [cx + (i % c - (c - 1) / 2) * gap, cy + ((r - 1) / 2 - Math.floor(i / c)) * gap]); };
  let top = H; const turnedView = !!(o.look && o.look.axis === 'y');
  const obj = (i, x0, y0, x1, y1) => { samples[i] = { value: list[i], box: [x0, y0, x1, y1] }; };
  const wrap = (i, f) => { out('EXCLUDE_OBJECT_START NAME=SAMPLE_' + (i + 1)); f(); out('EXCLUDE_OBJECT_END NAME=SAMPLE_' + (i + 1)); };
  if (test === 'aim') {
    obj(0, cx - 6, cy - 6, cx + 6, cy + 6);
    wrap(0, () => { for (const d of [-0.2, 0.2]) { go(cx - 5, cy + d, H); draw(cx + 5, cy + d, eOf(10), 25); } for (const d of [-0.2, 0.2]) { go(cx + d, cy - 5, H); draw(cx + d, cy + 5, eOf(10), 25); } });
    for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) views.push({ s: 0, x: cx + i * 2.5, y: cy + j * 2.5, look: [i * 2.5, j * 2.5] });
  } else if (test === 'pa') {
    const gap = 8, slow = melt(20), fast = melt(100);
    const turned = o.look.axis === 'y', P = (a, b) => (turned ? [cx + b, cy + a] : [cx + a, cy + b]);
    list.forEach((v, i) => { const b = (i - (list.length - 1) / 2) * gap, q = (a) => P(a, b), lo = P(-45, b - 1), hi = P(45, b + 1); obj(i, lo[0], lo[1], hi[0], hi[1]);
      wrap(i, () => { pull(); out('SET_PRESSURE_ADVANCE ADVANCE=' + R(v, 5)); go(...q(-45), H); draw(...q(-20), eOf(25), slow); draw(...q(20), eOf(40), fast); draw(...q(45), eOf(25), slow); });
      for (const a of [-20, 20]) views.push({ s: i, x: q(a)[0], y: q(a)[1] }); });
    pull(); out('SET_PRESSURE_ADVANCE ADVANCE=' + R(o.pa || 0, 5));
  } else if (test === 'flow') {
    const g = grid(list.length, 24); top = H * 4;
    for (let l = 1; l <= 4; l++) { if (l === 2) out('M106 S60'); g.forEach(([x, y], i) => { obj(i, x - 8, y - 8, x + 8, y + 8); wrap(i, () => fill(x, y, 15, H * l, (l % 2 === 0) !== turnedView, l === 1 ? 1 : list[i], melt(l === 1 ? 35 : 60))); }); }
    g.forEach(([x, y], i) => views.push({ s: i, x, y }));
  } else if (test === 'first') {
    grid(list.length, 24).forEach(([x, y], i) => { obj(i, x - 8, y - 8, x + 8, y + 8); wrap(i, () => fill(x, y, 15, Math.max(0.1, H + list[i]), !turnedView, 1, 35)); views.push({ s: i, x, y }); });
  } else if (test === 'temp') {
    // every sample is finished before the next one begins, far enough apart for the toolhead. 2 mm high
    const c = Math.ceil(Math.sqrt(list.length)), room = Math.floor((Math.min(o.bedX, o.bedY) - 20 - 36) / Math.max(1, c - 1)), gap = Math.min(80, room); if (gap < 50) no('This bed is too small for ' + list.length + ' samples. Use fewer');
    const g = grid(list.length, gap), layers = 10; top = H * layers; g.forEach(([x, y], i) => obj(i, x - 15, y - 16, x + 15, y + 15));
    const post = (x, y, h, sp) => { for (const s of [2.6, 2.15]) { if (s === 2.6) { out('G1 X' + R(x - s) + ' Y' + R(y - s) + ' F9000'); push(); } else draw(x - s, y - s, 0.02, sp); for (const [a, b] of [[s, -s], [s, s], [-s, s], [-s, -s]]) draw(x + a, y + b, eOf(2 * s), sp); } };
    list.map((v, i) => [v, i]).sort((a, b) => b[0] - a[0]).forEach(([v, i], n) => { const [x, y] = g[i]; wrap(i, () => {
      pull(); out('G1 Z' + R(top + 3) + ' F900'); out('M106 S0'); out('G1 X' + R(x - 13) + ' Y' + R(y + 14) + ' F9000'); z = top + 3;
      if (n) { out('M104 S' + Math.round(v)); out('TEMPERATURE_WAIT SENSOR=extruder MINIMUM=' + Math.round(v - 1) + ' MAXIMUM=' + Math.round(v + 1)); out('G4 P8000'); }
      // a line first: it takes away what oozed, and the plastic from before
      out('G1 Z' + R(H) + ' F900'); z = H; push(); for (const d of [0, 0.4]) { if (d) draw(x + 13, y + 14 - d, 0.02, 20); draw(x + (d ? -13 : 13), y + 14 - d, eOf(26) * 1.3, melt(20)); }
      for (let l = 1; l <= layers; l++) { const h = H * l, sp = melt(l === 1 ? 25 : 40); if (l === 2) out('M106 S80'); pull(); out('G1 Z' + R(h + 0.6) + ' F900'); out('G1 X' + R(x - 12.6) + ' Y' + R(y + 4.4) + ' F9000'); out('G1 Z' + R(h) + ' F900'); z = h; post(x - 10, y + 7, h, sp); pull(); post(x + 10, y + 7, h, sp); fill(x, y - 9, 12, h, (l % 2 === 0) !== turnedView, 1, melt(l === 1 ? 35 : 60)); }
    }); });
    g.forEach(([x, y], i) => { views.push({ s: i, x, y: y + 7, kind: 'threads' }); views.push({ s: i, x, y: y - 9, kind: 'surface' }); });
  } else if (t.group === 'cool') {
    // every block is finished before the next one begins: only then does it have its own fan and its own time
    const c = Math.ceil(Math.sqrt(list.length)), room = Math.floor((Math.min(o.bedX, o.bedY) - 20 - 30) / Math.max(1, c - 1)), gap = Math.min(80, room); if (gap < 60) no('This bed is too small for ' + list.length + ' samples. Use fewer');
    const g = grid(list.length, gap), layers = 20, size = 8, len = Math.max(2, Math.floor(size / pitch(H))) * (size + pitch(H)); top = H * layers; g.forEach(([x, y], i) => obj(i, x - 15, y - 6, x + 15, y + 15));
    list.forEach((v, i) => { const [x, y] = g[i], fan = test === 'cfan' ? Math.round(v * 2.55) : FAN, want = Math.max(3, test === 'ltime' ? v : LT); wrap(i, () => {
      pull(); out('G1 Z' + R(top + 3) + ' F900'); out('M106 S0'); out('G1 X' + R(x - 13) + ' Y' + R(y + 14) + ' F9000'); out('G1 Z' + R(H) + ' F900'); z = H; push(); draw(x + 13, y + 14, eOf(26) * 1.3, melt(20));
      for (let l = 1; l <= layers; l++) { const sp = l === 1 ? melt(30) : Math.max(10, Math.min(melt(80), len / want)), rest = l === 1 ? 0 : want - len / sp; if (l === 2) out('M106 S' + fan); fill(x, y, size, H * l, (l % 2 === 0) !== turnedView, 1, sp); if (rest > 0.3 && l < layers) { pull(); out('G1 Z' + R(H * l + 1) + ' F900'); z = H * l + 1; out('G1 X' + R(x) + ' Y' + R(y + 14) + ' F9000'); out('G4 P' + Math.round(rest * 1000)); } }
    }); views.push({ s: i, x, y }); });
  } else if (test === 'shrink') {
    // a plus sign: three outlines, a closed floor, then ribs. Each line begins in an inner corner, where no caliper goes
    const L = SIZE.long / 2, W = SIZE.short / 2, layers = 20, p = pitch(H); top = H * layers; if (Math.min(o.bedX, o.bedY) < SIZE.long + 30) no('This bed is too small for the test'); obj(0, cx - L, cy - L, cx + L, cy + L);
    const rows = (x0, y0, x1, y1, gap, along, sp) => { const wide = along ? y1 - y0 : x1 - x0, n = Math.max(2, Math.round(wide / gap)), s = wide / n, area = gap > p * 1.5 ? null : s, at = (k) => (along ? y0 : x0) + s * (k + 0.5), ends = along ? [x0, x1] : [y0, y1], far = ends[1] - ends[0], pt = (e, k) => (along ? [cx + ends[e], cy + at(k)] : [cx + at(k), cy + ends[e]]), e = (d) => (area ? d * area * H / AREA * fl : eOf(d)); go(...pt(0, 0), z); for (let k = 0; k < n; k++) { const q = k % 2 ? 0 : 1; draw(...pt(q, k), e(far), sp); if (k + 1 < n) draw(...pt(q, k + 1), e(s), sp); } };
    wrap(0, () => { for (let l = 1; l <= layers; l++) { if (l === 2) out('M106 S' + FAN); const h = H * l;
      for (const k of [2, 1, 0]) { const d = WD / 2 + k * p, a = L - d, b = W - d, c = [[b, -b], [a, -b], [a, b], [b, b], [b, a], [-b, a], [-b, b], [-a, b], [-a, -b], [-b, -b], [-b, -a], [b, -a], [b, -b]]; if (k === 2) go(cx + c[0][0], cy + c[0][1], h); else draw(cx + c[0][0], cy + c[0][1], 0.02, 40); for (let n = 1; n < c.length; n++) draw(cx + c[n][0], cy + c[n][1], eOf(Math.hypot(c[n][0] - c[n - 1][0], c[n][1] - c[n - 1][1])), melt(l === 1 ? 30 : k ? 60 : 40)); }
      const i = WD / 2 + 2.5 * p, a = L - i - p / 2, b = W - i - p / 2, solid = l <= 3, gap = solid ? p : 4, sp = melt(l === 1 ? 35 : 70); rows(-a, -b, a, b, gap, solid, sp); rows(-b, b + (solid ? 0 : 1), b, a, gap, true, sp); rows(-b, -a, b, -b - (solid ? 0 : 1), gap, true, sp);
    } });
  } else if (test === 'gap') {
    // six-sided rings grown together to a bar, and a peg. Sizes as the slicer would make them with your corrections
    const sk = 100 / num(o.shrink, 100, 90, 105, 'The shrinkage must be between 90 and 105 %'), xc = num(o.xyc, 0, -0.5, 0.5, 'The outline correction must be between -0.5 and 0.5 mm'), p = pitch(H), a0 = 5, low = 25, tall = 50, rim = (a0 + Math.max(...list)) * sk - xc + 2.2, P = 2 * rim, n = list.length, long = n * P, c30 = Math.cos(Math.PI / 6); top = H * tall;
    if (long + 60 > o.bedX) no('That many holes do not fit on this bed. Use fewer'); const X = (i) => cx + (i - (n - 1) / 2) * P, hex = (x, y, a, k) => [x + a / c30 * Math.sin(k * Math.PI / 3), y + a / c30 * Math.cos(k * Math.PI / 3)], py = cy - rim / c30 - 14, px = cx;
    list.forEach((_, i) => obj(i, X(i) - rim - (i ? 0 : 9), cy - rim / c30, X(i) + rim, cy + rim / c30)); { const b = samples[Math.floor((n - 1) / 2)].box; b[1] = py - 7; }
    const loop = (x, y, a, s, sp) => { const q = hex(x, y, a, 0); if (pulled || Math.hypot(at_[0] - q[0], at_[1] - q[1]) > 2) go(...q, z); else draw(...q, 0.02, sp); for (let k = 1; k <= 6; k++) draw(...hex(x, y, a, k), 2 * a * Math.tan(Math.PI / 6) * s * H / AREA * fl, sp); at_ = q; }; let at_ = [-99, -99];
    for (let l = 1; l <= tall; l++) { const h = H * l, foot = l <= 2 ? 0.2 : 0; if (l === 2) out('M106 S' + FAN);
      if (l <= low) list.forEach((v, i) => wrap(i, () => { const hole = (a0 + v) * sk - xc + foot, A = hole + WD / 2, B = rim - p / 2, m = Math.max(3, Math.round((B - A) / p) + 1), s = (B - A) / (m - 1); go(...hex(X(i), cy, A, 0), h); at_ = hex(X(i), cy, A, 0); for (let k = 0; k < m; k++) loop(X(i), cy, A + k * s, k ? s : p, melt(l === 1 ? 30 : k ? 60 : 35)); if (!i) { const x1 = X(0) - rim + 0.2; go(x1, cy - 4 * p, h); for (let k = 0; k < 9; k++) { const y = cy + (k - 4) * p, e = 8 * p * H / AREA * fl; draw(k % 2 ? x1 : x1 - 8, y, e, melt(40)); if (k < 8) draw(k % 2 ? x1 : x1 - 8, y + p, p * p * H / AREA * fl, melt(40)); } } }));
      // the peg: from the middle out, slow enough to harden once it is printed alone
      wrap(Math.floor((n - 1) / 2), () => { const A = a0 * sk + xc - foot - WD / 2, m = Math.floor(A / p), around = 2 * 6 * Math.tan(Math.PI / 6) * Array.from({ length: m }, (_, k) => A - k * p).reduce((u, v) => u + v, 0), sp = Math.max(8, Math.min(melt(l === 1 ? 30 : 50), l > low ? around / Math.max(LT, 6) : 1e3)); go(...hex(px, py, A - (m - 1) * p, 0), h); at_ = hex(px, py, A - (m - 1) * p, 0); for (let k = m - 1; k >= 0; k--) loop(px, py, A - k * p, p, sp); });
    }
  } else if (test === 'mvs') {
    // a slow base, then wide lines of 0.6 × 0.3 mm at the speed that gives the wanted flow
    const gap = 13, long = 80, h2 = 0.3, w2 = 0.6, p2 = w2 - h2 * (1 - Math.PI / 4), rows = 12, deep = rows * p2, turned = o.look.axis === 'y', P = (a, b) => (turned ? [cx + b, cy + a] : [cx + a, cy + b]), at = list.map((_, i) => (i - (list.length - 1) / 2) * gap), area = eOf(1, w2, h2) * AREA; top = H + h2;
    if (Math.max(...list) / area > 200) no('The highest value would need more than 200 mm/s. Choose a lower one'); list.forEach((_, i) => { const lo = P(-long / 2 - 1, at[i] - deep / 2 - 1), hi = P(long / 2 + 1, at[i] + deep / 2 + 1); obj(i, lo[0], lo[1], hi[0], hi[1]); });
    list.forEach((_, i) => wrap(i, () => { const p = pitch(H), n = Math.floor(deep / p), y = (k) => at[i] - (n - 1) * p / 2 + k * p; go(...P(-long / 2, y(0)), H); for (let k = 0; k < n; k++) { const s = k % 2 ? -1 : 1; draw(...P(s * long / 2, y(k)), long * p * H / AREA * fl, melt(50)); if (k + 1 < n) draw(...P(s * long / 2, y(k + 1)), p * p * H / AREA * fl, melt(50)); } }));
    out('M106 S60');
    list.forEach((v, i) => wrap(i, () => { const y = (k) => at[i] - (rows - 1) * p2 / 2 + k * p2, sp = v / area; pull(); out('G1 Z' + R(top + 0.6) + ' F900'); out('G1 X' + P(-long / 2, y(0)).map((q) => R(q)).join(' Y') + ' F9000'); out('G4 P1500'); z = top; out('G1 Z' + R(top) + ' F900'); push(); for (let k = 0; k < rows; k++) { const s = k % 2 ? -1 : 1; draw(...P(s * long / 2, y(k)), eOf(long, w2, h2), sp); if (k + 1 < rows) draw(...P(s * long / 2, y(k + 1)), eOf(p2, w2, h2), sp); } }));
    // the later lines count: by then the hotend has been busy for a while
    list.forEach((_, i) => { const q = P(0, at[i] + 1.2); views.push({ s: i, x: q[0], y: q[1] }); });
  } else if (t.group === 'bridge') {
    const B = { bfan: Number(o.bfan), bspeed: Number(o.bspeed), bflow: Number(o.bflow) }; for (const k of Object.keys(B)) if (k !== test && !(B[k] >= TESTS[k].lim[0] && B[k] <= TESTS[k].lim[1])) no('Enter the bridge ' + k.slice(1) + ', between ' + TESTS[k].lim[0] + ' and ' + TESTS[k].lim[1]);
    // two posts with a 25 mm gap, 5 mm deep, side by side; the bridge runs across the picture
    const layers = 20, gap = 14, half = 12.5, long = 6, deep = 5, P = (a, b) => (turnedView ? [cx + b, cy + a] : [cx + a, cy + b]), row_ = list.map((_, i) => (i - (list.length - 1) / 2) * gap); top = H * (layers + 1);
    list.forEach((_, i) => { const lo = P(-half - long, row_[i] - deep / 2), hi = P(half + long, row_[i] + deep / 2); obj(i, lo[0], lo[1], hi[0], hi[1]); });
    for (let l = 1; l <= layers; l++) {
      if (l === 2) out('M106 S60');
      list.forEach((_, i) => wrap(i, () => { for (const a of [-half - long / 2, half + long / 2]) for (const q of [0.225, 0.675]) { const x = long / 2 - q, y = deep / 2 - q; if (q < 0.5) go(...P(a - x, row_[i] - y), H * l); else draw(...P(a - x, row_[i] - y), 0.02, 40); for (const [u, v, d] of [[x, -y, 2 * x], [x, y, 2 * y], [-x, y, 2 * x], [-x, -y, 2 * y]]) draw(...P(a + u, row_[i] + v), eOf(d), l === 1 ? 25 : 60); } }));
    }
    // plastic per mm: a flat line like any other, or a round strand as thick as the nozzle
    const p = o.thick ? 0.42 : pitch(H), vol = (o.thick ? Math.PI * 0.16 / 4 : p * H) / AREA * fl, n = Math.floor(deep / p);
    list.forEach((v, i) => wrap(i, () => {
      const V = Object.assign({}, B, { [test]: v }), end = half + long - 0.5, y = (k) => row_[i] - (n - 1) * p / 2 + k * p; pull(); out('G1 Z' + R(top + 0.8) + ' F900'); out('M106 S' + Math.round(V.bfan * 2.55)); out('G1 X' + P(-end, y(0)).map((q) => R(q)).join(' Y') + ' F9000'); out('G4 P1500'); z = top; out('G1 Z' + R(top) + ' F900'); push();
      for (let k = 0; k < n; k++) { const s = k % 2 ? -1 : 1; draw(...P(s * -(half + 0.5), y(k)), (long - 1) * vol, 30); draw(...P(s * (half + 0.5), y(k)), (2 * half + 1) * vol * V.bflow, V.bspeed); draw(...P(s * end, y(k)), (long - 1) * vol, 30); if (k + 1 < n) draw(...P(s * end, y(k + 1)), p * vol, 30); }
    }));
    list.forEach((_, i) => { const q = P(0, row_[i]); views.push({ s: i, x: q[0], y: q[1] }); });
  } else {
    const gap = 16, layers = 15; top = H * layers; const post = (x, y, h, sp) => { for (const s of [2.6, 2.15]) { if (s === 2.6) { out('G1 X' + R(x - s) + ' Y' + R(y - s) + ' F9000'); push(); } else draw(x - s, y - s, 0.02, sp); for (const [a, b] of [[s, -s], [s, s], [-s, s], [-s, -s]]) draw(x + a, y + b, eOf(2 * s), sp); } };
    const rows = list.map((_, i) => cy + (i - (list.length - 1) / 2) * gap); list.forEach((_, i) => obj(i, cx - 14, rows[i] - 3, cx + 14, rows[i] + 3));
    for (let l = 1; l <= layers; l++) { if (l === 2) out('M106 S' + FAN); list.forEach((v, i) => wrap(i, () => { const h = H * l, sp = l === 1 ? 25 : 40; pull(); out('G1 Z' + R(Math.max(z, h) + 0.6) + ' F900'); out('G1 X' + R(cx - 12.6) + ' Y' + R(rows[i] - 2.6) + ' F9000'); out('G1 Z' + R(h) + ' F900'); z = h; post(cx - 10, rows[i], h, sp); pull(v); post(cx + 10, rows[i], h, sp); })); }
    list.forEach((_, i) => views.push({ s: i, x: cx, y: rows[i] }));
  }
  if (own) { body.unshift('SET_PRESSURE_ADVANCE ADVANCE=' + R(pa, 5)); pull(); out('SET_PRESSURE_ADVANCE ADVANCE=' + R(o.pa || 0, 5)); }
  // the pictures: cooler, pulled back, parked just above each sample
  const look = o.look || { dx: 0, dy: 0 }; pull(); if (4 - pulled > 0) out('G1 E-' + R(4 - pulled) + ' F2100');
  out('G1 Z' + R(top + 5) + ' F900'); out('M106 S0'); out('M104 S' + Math.max(185, Math.round(temp - 50)));
  for (const v of views) {
    if (test !== 'aim') { v.x += look.dx; v.y += look.dy; } v.z = +(top + 1).toFixed(3); v.x = +v.x.toFixed(3); v.y = +v.y.toFixed(3);
    out('G1 X' + R(v.x) + ' Y' + R(v.y) + ' F9000'); out('G1 Z' + R(v.z) + ' F900'); out('M400'); out('G4 P4000'); out('M400'); out('G1 Z' + R(top + 4) + ' F900');
  }
  const head = ['; VoronCAM tuning test: ' + t.name, '; ' + (test === 'aim' ? 'one cross' : list.map((v) => R(v, 5)).join(', '))];
  samples.forEach((s, i) => { const b = s.box; head.push('EXCLUDE_OBJECT_DEFINE NAME=SAMPLE_' + (i + 1) + ' CENTER=' + R((b[0] + b[2]) / 2) + ',' + R((b[1] + b[3]) / 2) + ' POLYGON=[[' + [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].map((q) => q.map((n) => R(n)).join(',')).join('],[') + ']]'); });
  head.push(fillIn(o.start, temp, bed), 'G90', 'M83', 'G1 Z2 F900');
  const lines = head.concat(body, [fillIn(o.end, temp, bed)]), used = check(lines, o);
  return { gcode: lines.join('\n') + '\n', views, samples, used };
}
const fillIn = (s, temp, bed) => String(s).replace(/\{temp\}/g, String(Math.round(temp))).replace(/\{bed\}/g, String(Math.round(bed)));
/** Reads the finished file once more and refuses anything out of bounds. The last stop before the printer. */
function check(lines, o) {
  let e = 0, maxE = 0, own = 0;
  for (const l of lines) {
    if (l[0] === ';') continue; const c = l.split(' ')[0];
    if (l === fillIn(o.start, o.temp, o.bed) || l === fillIn(o.end, o.temp, o.bed)) { own++; continue; }
    if (!/^(G1|G4|G90|M83|M400|M104|M106|TEMPERATURE_WAIT|SET_PRESSURE_ADVANCE|EXCLUDE_OBJECT_(DEFINE|START|END))$/.test(c)) no('Refused: ' + l);
    if (/NaN|undefined|Infinity/.test(l)) no('Refused: ' + l); if (c === 'M104' && !(+l.slice(6) >= 130 && +l.slice(6) <= 300)) no('Refused: ' + l); if (c === 'TEMPERATURE_WAIT' && !/^TEMPERATURE_WAIT SENSOR=extruder MINIMUM=\d{3} MAXIMUM=\d{3}$/.test(l)) no('Refused: ' + l); if (c !== 'G1') continue;
    const q = Object.fromEntries(l.split(' ').slice(1).map((w) => [w[0], +w.slice(1)]));
    if (('X' in q && !(q.X >= 10 && q.X <= o.bedX - 10)) || ('Y' in q && !(q.Y >= 10 && q.Y <= o.bedY - 10))) no('The test does not fit on this bed');
    if ('Z' in q && !(q.Z >= 0.1 && q.Z <= 20)) no('Refused: ' + l); if ('F' in q && !(q.F > 0 && q.F <= 12000)) no('Refused: ' + l);
    if ('E' in q) { if (Math.abs(q.E) > 10) no('Refused: ' + l); e += q.E; maxE = Math.max(maxE, e); }
  }
  if (own !== 2) no('Enter the start and the end line'); return maxE;
}
/** Suggests what to do with the scores of one test. */
async function judge(test, pics, look, views = []) {
  const { spot, scale } = look;
  const out = [];
  for (const [k, p] of pics.entries()) { if (!p) { out.push({ ok: false, why: 'No picture' }); continue; } try { const g = await M.load(p); out.push(test === 'pa' ? M.line(g, spot, scale) : test === 'retract' || (views[k] && views[k].kind === 'threads') ? M.strings(g, spot) : TESTS[test].group === 'bridge' ? M.bridge(g, spot, scale) : M.surface(g, spot, scale)); } catch (e) { out.push({ ok: false, why: e.message }); } }
  return TESTS[test].group === 'bridge' ? M.bridges(out) : test === 'temp' ? M.heats(out, views) : out;
}

/**
 * Caliper readings of the plus sign. The long and the short side of one direction have the same outline error,
 * so their difference gives the shrinkage, and what is left over is the outline.
 */
function sizes(m) {
  const v = {}; for (const [k, [n, d]] of Object.entries(SIZE.ask)) { const x = Number(String(m && m[k] != null ? m[k] : '').replace(',', '.')); if (!(x > 0)) no('Enter all four readings, in mm'); if (Math.abs(x - d) > d * 0.04 + 0.6) no(n + ' should be close to ' + d + ' mm. You entered ' + x); v[k] = x; }
  const S = SIZE.long - SIZE.short, kx = (v.xl - v.xs) / S, ky = (v.yl - v.ys) / S, k = (kx + ky) / 2, fat = ((v.xs - SIZE.short * kx) + (v.ys - SIZE.short * ky)) / 2, text = [];
  if (Math.abs(kx - ky) > 0.0015) text.push('X and Y differ by ' + (Math.abs(kx - ky) * 100).toFixed(2) + ' %. Plastic shrinks the same both ways, so this comes from the printer: check the belts. Or one reading is off, so measure again.');
  if (k > 1.002) text.push('The part is larger than it should be. Plastic does not grow, so check rotation_distance of X and Y.');
  if (Math.abs(fat) > 0.3) text.push('The outline is off by ' + Math.abs(fat).toFixed(2) + ' mm. That much usually means that the flow is not right yet.');
  return { m: v, x: +(kx * 100).toFixed(2), y: +(ky * 100).toFixed(2), shrink: +(k * 100).toFixed(2), xyc: +(-fat / 2 / k).toFixed(3) || 0, warn: text.join(' ') };
}
/** Heat soak minutes for this one test, for start macros that take SOAK. Empty leaves it to the macro. */
function soak(v, line) {
  if (v === '' || v === undefined || v === null) return ''; const n = Number(v); if (!Number.isInteger(n) || n < 0 || n > 60) no('The heat soak must be between 0 and 60 whole minutes');
  if (/ SOAK=/.test(line)) no('The start line already sets SOAK. Take it out there first.'); return ' SOAK=' + n;
}
class Tuner {
  constructor({ store, printer, monitor, library, log }) {
    Object.assign(this, { store, printer, monitor, library, log }); this.root = path.join(store.dir, 'tune'); fs.mkdirSync(this.root, { recursive: true });
    this.runs = new Map(); for (const id of fs.readdirSync(this.root)) { const r = readJson(path.join(this.root, id, 'run.json'), null); if (r && r.id === id) this.runs.set(id, r); }
    this.cur = null; this.stopped = false; const had = fs.existsSync(path.join(store.dir, 'filaments.json')); this.filaments = Filaments.open(store.dir, [...this.runs.values()]); if (!had) for (const r of this.runs.values()) if (r.fid) this.save(r); this.steps = PrinterSteps.open(this.root);
    for (const r of this.runs.values()) if (['starting', 'running'].includes(r.status)) { if (r.status === 'running') { this.cur = r; this.follow(r); } else { r.status = 'stopped'; r.message = 'VoronCAM was restarted before the test began'; this.save(r); } } else if (r.status === 'measuring') this.measure(r).catch(() => {});
  }
  stop() { this.stopped = true; }
  save(r) { writeAtomic(path.join(this.root, r.id, 'run.json'), JSON.stringify(r)); }
  pic(id, name) { if (!this.runs.has(id) || !/^\d{1,2}\.jpg$/.test(name)) return null; const f = path.join(this.root, id, name); return fs.existsSync(f) ? f : null; }
  list() { return [...this.runs.values()].sort((a, b) => b.at - a.at); }
  get look() { return readJson(path.join(this.root, 'look.json'), null); }
  view() {
    const last = this.library.list().find((p) => !p.tune && p.meta && p.meta.extr), s = this.monitor.s;
    return { tests: TESTS, size: SIZE.ask, filaments: this.filaments.view(), steps: this.steps.view(), waiting: this.waiting(), look: this.look, run: this.cur, runs: this.list().filter((r) => r !== this.cur).slice(0, 40), printer: this.monitor.state.status, online: this.monitor.state.online, camera: this.monitor.cams.nozzle.configured, now: { warm: this.warm(), pa: s.extruder ? s.extruder.pressure_advance : null, temp: last ? last.meta.extr : 240, bed: last ? last.meta.bed : 60, filament: last ? last.filament || last.material : '', bridge: this.bridgeNow(), paUse: this.paNow() } };
  }
  /** Still hot from the last test, and the start macro takes SOAK: then a long heat soak is not needed again. */
  warm() { const r = this.list()[0], b = this.monitor.s.heater_bed, f = this.monitor.facts; return !!(r && r.over && Date.now() - r.over < 15 * 60e3 && b && r.bed && b.temperature > r.bed * 0.85 && f && f.soak); }
  /** Pressure advance for the other tests: what you chose here, else what the slicer last used, else what is set now. */
  paNow() {
    const r = this.list().find((x) => x.test === 'pa' && typeof x.chosen === 'number'), p = this.library.list().filter((x) => !x.tune).slice(0, 5).map((x) => [x, this.library.slicer(x.id)]).find((x) => x[1]);
    const v = p && p[1].enable_pressure_advance === '1' ? parseFloat(p[1].pressure_advance) : NaN, live = this.monitor.s.extruder ? this.monitor.s.extruder.pressure_advance : null;
    // the newer of the two counts
    if (Number.isFinite(v) && v >= 0 && v <= 1 && !(r && r.at > p[0].started)) return { value: v, from: 'your last print' }; if (r) return { value: r.chosen, from: 'the test you ran here' }; return { value: live, from: 'the printer' };
  }
  /** Bridge settings to start from: what you chose here, else what the slicer last used. */
  bridgeNow() {
    const o = { bfan: 80, bspeed: 30, bflow: 1, thick: false, from: '' }; let s = null; for (const p of this.library.list().filter((x) => !x.tune).slice(0, 5)) { s = this.library.slicer(p.id); if (s) break; }
    const n = (k, d) => { const v = parseFloat(s && s[k]); return Number.isFinite(v) ? v * (d || 1) : null; }, put = (k, v) => { if (v != null && v >= TESTS[k].lim[0] && v <= TESTS[k].lim[1]) { o[k] = v; o.from = 'slicer'; } };
    put('bfan', n('overhang_fan_speed')); put('bspeed', n('bridge_speed')); put('bflow', n('bridge_flow')); if (s) o.thick = s.thick_bridges === '1';
    for (const k of ['bfan', 'bspeed', 'bflow']) { const r = this.list().find((x) => x.test === k && typeof x.chosen === 'number'); if (r) o[k] = r.chosen; } return o;
  }
  /** Filaments of your recent prints, with the slicer's values, to begin an entry with. */
  printed() {
    const out = new Map(); for (const p of this.library.list().filter((x) => !x.tune).slice(0, 60)) { const n = String(p.filament || p.material || '').split(';')[0].replace(/^"|"$/g, '').replace(/ @.*$/, '').trim().slice(0, 60); if (!n || out.has(n.toLowerCase())) continue; const s = this.library.slicer(p.id) || {}, v = String(s.filament_vendor || '').split(/[;,]/)[0].replace(/"/g, '').trim(); out.set(n.toLowerCase(), { name: n, brand: v && v.toLowerCase() !== 'generic' && !n.toLowerCase().includes(v.toLowerCase()) ? v : '', material: Filaments.guess(p.material) || Filaments.guess(n), at: p.started, values: Filaments.fromSlicer(s, p.meta || {}) }); }
    return [...out.values()].slice(0, 20);
  }
  options(test, b) { const c = this.store.cfg, s = this.monitor.s; return { temp: Number(b.temp), bed: Number(b.bed), flow: Number(b.flow) || 1, from: b.from, to: b.to, step: b.step, bfan: b.bfan, bspeed: b.bspeed, bflow: b.bflow, thick: b.thick === true, paNow: b.paNow, retract: b.retract, rspeed: b.rspeed, mvs: test === 'mvs' ? '' : b.mvs, cfan: b.cfan, ltime: b.ltime, shrink: b.shrink, xyc: b.xyc, bedX: c.printer.bedX, bedY: c.printer.bedY, look: this.look, start: c.tune.start + soak(b.soak, c.tune.start), end: c.tune.end, pa: (s.extruder && s.extruder.pressure_advance) || 0 }; }
  plan(test, b) { const o = this.options(test, b), r = build(test, o); return { samples: r.samples, views: r.views.length, filament: Math.round(r.used), gcode: r.gcode }; }
  async start(test, b) {
    if (this.cur) no('A test is already running'); if (!TESTS[test]) no('Unknown test'); if (b.clear !== true) no('Confirm first that the bed is clear and you are at the printer');
    if (!TESTS[test].hand && !this.monitor.cams.nozzle.configured) no('The assistant needs a nozzle camera. Choose it in Settings.');
    const spool = b.fid ? this.filaments.get(String(b.fid)) : null; if (b.fid && !spool) no('That filament is not in the library'); const o = this.options(test, b); // the value to go back to must be the one that is set right now
    const live = await this.printer.query({ extruder: 'pressure_advance' }); if (live.extruder && typeof live.extruder.pressure_advance === 'number') o.pa = live.extruder.pressure_advance; else if (test === 'pa' || (test !== 'aim' && o.paNow != null && o.paNow !== '')) no('The printer did not say its present pressure advance');
    if (this.cur) no('A test is already running');
    if (test === 'temp') o.temp = Math.max(...values(test, o)); const plan = build(test, o), id = crypto.randomBytes(5).toString('hex');
    const keep = ['from', 'to', 'step', 'temp', 'bed', 'flow', 'paNow', 'retract', 'rspeed', 'mvs', 'bfan', 'bspeed', 'bflow', 'thick', 'cfan', 'ltime', 'shrink', 'xyc']; const r = { id, test, set: Object.fromEntries(keep.filter((k) => b[k] !== undefined && b[k] !== null).map((k) => [k, typeof b[k] === 'string' ? b[k].slice(0, 20) : b[k]])), at: Date.now(), status: 'starting', stage: 'Checking the printer', values: plan.samples.map((s) => s.value), views: plan.views, got: [], temp: o.temp, bed: o.bed, flow: o.flow, pa: o.pa, paNow: test === 'pa' || test === 'aim' || o.paNow == null || o.paNow === '' ? null : Number(o.paNow), fid: spool && test !== 'aim' ? spool.id : '', filament: (spool ? Filaments.label(spool) : String(b.filament || '')).slice(0, 120), file: 'voroncam/VoronCAM ' + TESTS[test].name.toLowerCase() + '.gcode' };
    this.cur = r;
    try {
      const idle = async () => { const s = await this.printer.query({ print_stats: 'state', webhooks: 'state' }); if (!s.webhooks || s.webhooks.state !== 'ready') no('Klipper is not ready'); if (['printing', 'paused'].includes(s.print_stats.state)) no('The printer is busy. Start the test when the print is done.'); };
      await idle();
      if (this.monitor.ai.hasVision && b.force !== true) { r.stage = 'Looking at the bed'; let v = null; try { v = await this.monitor.lookAtBed(); } catch (e) { /* you said it is clear */ } if (v && v.bed === 'object') { const e = new TuneError('The camera sees something on the bed: ' + (v.reason || 'an object')); e.bed = true; throw e; } }
      r.stage = 'Sending the test to the printer'; await this.printer.upload(r.file, plan.gcode);
      await idle(); if (this.stopped) no('VoronCAM is stopping');
      fs.mkdirSync(path.join(this.root, id), { recursive: true }); this.runs.set(id, r); this.save(r); await this.printer.startPrint(r.file);
      r.status = 'running'; r.stage = 'Heating, homing and leveling'; r.begun = Date.now(); this.save(r); this.log('tuning test started: ' + TESTS[test].name); this.follow(r); return r;
    } catch (e) { this.cur = null; if (this.runs.has(id)) { r.status = 'stopped'; r.message = e.message; this.save(r); } throw e; }
  }
  async cancel() { if (!this.cur || this.cur.status !== 'running') no('No test is running'); this.cur.stage = 'Stopping'; await this.printer.cancel(); }
  /** Watches the toolhead. When it stands still over a sample, takes a picture. */
  async follow(r) {
    const cam = this.monitor.cams.nozzle; let still = -1, lost = 0;
    while (!this.stopped && this.cur === r) {
      if (!TESTS[r.test].hand) cam.want('tune', 20e3); await new Promise((k) => setTimeout(k, 250));
      let s; try { s = await this.printer.query({ motion_report: 'live_position,live_velocity,live_extruder_velocity', print_stats: 'state,filename,print_duration,filament_used,message', webhooks: 'state', display_status: 'message' }); lost = 0; } catch (e) { if (++lost > 240) return this.end(r, 'stopped', 'Lost contact with the printer'); continue; }
      const st = s.webhooks && s.webhooks.state !== 'ready' ? 'error' : s.print_stats.state;
      if (st === 'printing' && s.print_stats.filename === r.file) r.seen = true;
      if (!['printing', 'paused'].includes(st) || s.print_stats.filename !== r.file) { if (!r.seen && Date.now() - r.begun < 20e3) continue; return this.end(r, st === 'complete' && s.print_stats.filename === r.file ? 'measuring' : 'stopped', st === 'cancelled' ? 'The test was cancelled' : st === 'error' ? this.why(s) : 'The test did not finish'); }
      const cur = this.monitor.cur; if (cur && cur.print.file === r.file && cur.print.tune !== r.id) { cur.print.tune = r.id; r.print = cur.print.id; }
      const p = s.motion_report.live_position, v = s.motion_report.live_velocity;
      if (st === 'paused') r.stage = 'Paused'; else if (r.got.filter(Boolean).length) r.stage = 'Taking pictures: ' + r.got.filter(Boolean).length + ' of ' + r.views.length; else if (s.print_stats.print_duration > 0) r.stage = 'Printing the samples'; else { const m = String((s.display_status && s.display_status.message) || '').slice(0, 80); r.stage = 'Heating, homing and leveling' + (m ? ' (' + m.replace(/\.+$/, '') + ')' : ''); }
      // skew correction can move the real position a few millimeters, so the nearest view counts
      let best = -1, d = 3.2; if (st === 'printing' && v < 0.5) r.views.forEach((q, i) => { const k = Math.hypot(p[0] - q.x, p[1] - q.y); if (k < d && Math.abs(p[2] - q.z) < 0.7) { d = k; best = i; } });
      if (best >= 0 && best === still && !r.got[best] && s.print_stats.print_duration > 0) {
        r.got[best] = true; await new Promise((k) => setTimeout(k, 700)); // the camera's picture is a little behind
        try {
          let pick = null, top = -1; for (let i = 0; i < 3; i++) { const j = await image.jpeg(await cam.next(1500), this.store.cfg.cameras.nozzle, 1280, 3), e = M.sharp(await M.load(j), (this.look && this.look.spot) || [0.5, 0.6]); if (e > top) { top = e; pick = j; } }
          fs.writeFileSync(path.join(this.root, r.id, best + '.jpg'), pick); this.save(r);
        } catch (e) { r.got[best] = false; this.log('tuning picture ' + (best + 1) + ': ' + e.message); }
      }
      still = best;
    }
  }
  /** What Klipper said when it stopped, and what that means. */
  why(s) { const m = String((s.webhooks && s.webhooks.state !== 'ready' ? 'Klipper is not running' : s.print_stats && s.print_stats.message) || '').split('\n')[0].slice(0, 200), h = explain(m); return 'Klipper stopped the test' + (m ? ': ' + m.replace(/[.\s]+$/, '') + '.' : '.') + (h ? ' ' + h : ''); }
  async end(r, status, message) {
    if (this.cur !== r) return; r.over = Date.now(); r.status = status; r.message = status === 'stopped' ? message : ''; r.stage = ''; this.cur = null;
    // a cancelled test never reaches its own last lines
    if (r.test === 'pa' || r.paNow != null) try { await this.printer.gcode('SET_PRESSURE_ADVANCE ADVANCE=' + R(r.pa, 5)); } catch (e) { this.log('pressure advance could not be set back: ' + e.message); r.message = (r.message + ' Pressure advance could not be set back to ' + r.pa + '. Restart Klipper before you print.').trim(); }
    this.save(r); this.log('tuning test ' + (status === 'stopped' ? 'stopped: ' + r.message : 'printed')); if (status === 'measuring') await this.measure(r).catch((e) => { r.status = 'done'; r.advice = { best: null, sure: 'none', text: 'The pictures could not be measured: ' + e.message }; this.save(r); });
  }
  async measure(r) {
    if (TESTS[r.test].hand) { r.results = []; r.advice = { best: null, sure: 'none', text: '' }; r.status = 'done'; this.save(r); return; }
    const pics = r.views.map((_, i) => { const f = this.pic(r.id, i + '.jpg'); return f ? fs.readFileSync(f) : null; });
    if (r.test === 'aim') { r.sharp = []; for (const p of pics) { let n = 0; if (p) { const g = await M.load(p); for (let y = 0.4; y < 0.95; y += 0.1) for (let x = 0.25; x < 0.8; x += 0.1) n = Math.max(n, M.sharp(g, [x, y], 60)); } r.sharp.push(Math.round(n)); } r.status = 'done'; this.save(r); return; }
    const look = this.look; const m = await judge(r.test, pics, look, r.views);
    r.results = r.values.map((value, i) => { const own = r.views.map((v, k) => [v, m[k], k]).filter((q) => q[0].s === i), ok = own.filter((q) => q[1].ok); return { value, pics: own.filter((q) => pics[q[2]]).map((q) => q[2]), score: ok.length === own.length ? +(ok.reduce((a, q) => a + q[1].score, 0) / ok.length).toFixed(4) : null, why: (own.find((q) => !q[1].ok) || [0, {}])[1].why || '' }; });
    r.advice = r.test === 'retract' ? M.rankThreads(r.results) : r.test === 'temp' ? M.rankHeat(r.results) : r.test === 'mvs' ? M.rankMelt(r.results) : TESTS[r.test].group === 'cool' ? M.rankFirst(r.results, r.test === 'cfan' ? 'fan' : 'time') : M.rank(r.results);
    // the end of what is possible is not the end of the range
    { const l = TESTS[r.test].lim, v = r.advice.sure === 'edge' && r.values[r.advice.best]; if (!['retract', 'temp', 'mvs'].includes(r.test) && (v === l[0] || v === l[1]) && r.advice.sure === 'edge') r.advice = { best: r.advice.best, sure: 'medium', text: 'Likely the best, and there is nothing beyond it to try.' }; } r.status = 'done'; this.save(r);
  }
  /** You tapped the cross in one picture. Finding it in the neighbors tells which way the camera faces, and its scale. */
  async aim(id, n, spot) {
    const r = this.runs.get(id), v = r && r.test === 'aim' && r.views[n]; if (!v || !this.pic(id, n + '.jpg')) no('That picture is not here');
    if (!(Array.isArray(spot) && spot.length === 2 && spot.every((x) => typeof x === 'number' && x > 0.02 && x < 0.98))) no('Tap on the middle of the cross');
    const g = await M.load(fs.readFileSync(this.pic(id, n + '.jpg'))), way = { x: [], y: [] };
    for (const [k, d] of [['x', 1], ['x', -1], ['y', 5], ['y', -5]]) { const m = n + d, q = r.views[m]; if (!q || (k === 'x' && Math.floor(m / 5) !== Math.floor(n / 5))) continue; const f = this.pic(id, m + '.jpg'); if (!f) continue; const s = M.shift(g, await M.load(fs.readFileSync(f)), spot); if (s.like > 0.55) way[k].push([Math.abs(s.dx) / 2.5, s.like]); }
    const px = (k) => (way[k].length ? M.median(way[k].map((q) => q[0])) : 0), x = px('x'), y = px('y'), big = Math.max(x, y), sure = big > 12 && Math.min(x, y) < big * 0.7;
    const look = { dx: v.look[0], dy: v.look[1], spot, axis: sure && y > x ? 'y' : 'x', sure, scale: sure ? Math.round(big) : 50, at: Date.now(), run: id };
    writeAtomic(path.join(this.root, 'look.json'), JSON.stringify(look)); r.chosen = n; this.save(r); return look;
  }
  turn(axis) { const l = this.look; if (!l || !['x', 'y'].includes(axis)) no('Aim the camera first'); l.axis = axis; l.sure = true; writeAtomic(path.join(this.root, 'look.json'), JSON.stringify(l)); }
  /** Finished tests that wait for your choice. A newer test of the same kind takes the place of an older one. */
  waiting() {
    const seen = new Set(), out = []; for (const r of this.list()) { if (r.status !== 'done') continue; const k = r.test + '|' + (r.test === 'aim' ? '' : r.fid || r.filament); if (seen.has(k)) continue; seen.add(k); if (r.chosen == null && !r.skip && Date.now() - r.at < 14 * 864e5) out.push({ id: r.id, test: r.test }); } return out;
  }
  /** None of the samples is used, so the test does not wait any longer. */
  skip(id) { const r = this.runs.get(id); if (!r || r.status !== 'done') no('That test is not here'); r.skip = true; this.save(r); }
  choose(id, value, fid) { const r = this.runs.get(id); if (r) r.skip = false; if (r && !r.fid && fid) { const f = this.filaments.get(String(fid)); if (!f) no('That filament is not in the library'); r.fid = f.id; r.filament = Filaments.label(f); } if (!r || r.status !== 'done' || TESTS[r.test].fixed || !r.values.includes(value)) no('That sample is not here'); r.chosen = value;
    const k = TESTS[r.test].save, s = TESTS[r.test].unit, v = r.test === 'flow' ? (r.flow || 1) * value : r.test === 'mvs' ? Math.max(1, value * 0.85) : value;
    r.saved = k ? { k, v: +v.toFixed(Filaments.FIELDS[k].digits) } : null;
    if (k && r.fid) { try { if (!this.filaments.result(r.fid, k, r.saved.v, r.id, r.test === 'mvs' ? '15 % below the last good sample, ' + value + s : '')) r.fid = ''; } catch (e) { no(e.message); } } this.save(r); return r; }
  /** The caliper readings of the size test. Gives shrinkage and outline correction, both for the library. */
  sized(id, m, fid) {
    const r = this.runs.get(id); if (!r || r.test !== 'shrink' || r.status !== 'done') no('That test is not here'); const q = sizes(m);
    if (!r.fid && fid) { const f = this.filaments.get(String(fid)); if (!f) no('That filament is not in the library'); r.fid = f.id; r.filament = Filaments.label(f); }
    Object.assign(r, { skip: false, size: q, chosen: q.shrink, saved: { k: 'shrink', v: q.shrink } }); try { if (r.fid && !(this.filaments.result(r.fid, 'shrink', q.shrink, r.id, '') && this.filaments.result(r.fid, 'xyc', q.xyc, r.id, ''))) r.fid = ''; } catch (e) { no(e.message); } this.save(r); return r;
  }
  /** Only pressure advance can be set live. It lasts until Klipper restarts. */
  async use(id) {
    const r = this.runs.get(id); if (!r || r.test !== 'pa' || typeof r.chosen !== 'number') no('Choose a sample first'); if (this.cur) no('Wait until the test is done');
    const s = await this.printer.query({ print_stats: 'state' }); if (['printing', 'paused'].includes(s.print_stats.state)) no('Not while something is printing'); await this.printer.gcode('SET_PRESSURE_ADVANCE ADVANCE=' + R(r.chosen, 5)); r.used = Date.now(); this.save(r);
  }
  remove(id) { if (this.cur && this.cur.id === id) no('The test is still running'); if (!this.runs.delete(id)) no('Not found'); fs.rmSync(path.join(this.root, id), { recursive: true, force: true }); }
}
module.exports = { sizes, SIZE, Tuner, TuneError, TESTS, build, values, check, judge, soak };
