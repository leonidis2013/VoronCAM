/*
 * Does the whole print fit on the printer? Klipper only notices a move past the end of an axis when it gets
 * there, which can be hours into a print. Skew correction makes it worse: it moves tall or far away places by
 * millimeters, and no slicer knows about it. So the file is read once as the print starts.
 */
'use strict';
const SIDES = [['X', 0], ['Y', 1], ['Z', 2]];

/** lim: { min: [x, y, z], max: [x, y, z] }, skew: { xy, xz, yz } factors as Klipper keeps them, or null. */
class Reach {
  constructor(lim, skew) { Object.assign(this, { lim, skew: skew || null, rest: '', p: [null, null, null], abs: true, first: null, over: {}, bytes: 0 }); }
  push(text) { this.bytes += text.length; const l = (this.rest + text).split('\n'); this.rest = l.pop(); for (const s of l) this.line(s); }
  /** Where Klipper really sends the toolhead. The same sum as in its skew_correction. */
  real(x, y, z) { const k = this.skew; return k ? [x - y * k.xy - z * (k.xz - k.xy * k.yz), y - z * k.yz, z] : [x, y, z]; }
  line(s) {
    if (s[0] !== 'G') return; const g = /^G(\d+)(?=[\s;]|$)/.exec(s); if (!g) return; const n = +g[1];
    if (n === 90) this.abs = true; else if (n === 91) this.abs = false; if (n > 3) return;
    const p = this.p, semi = s.indexOf(';'); let moved = false;
    for (const m of (semi < 0 ? s : s.slice(0, semi)).matchAll(/([XYZ])(-?\d*\.?\d+)/g)) { const i = 'XYZ'.indexOf(m[1]); if (this.abs) p[i] = +m[2]; else if (p[i] != null) p[i] += +m[2]; moved = true; }
    if (!moved || p[0] == null || p[1] == null) return;
    const r = this.real(p[0], p[1], p[2] || 0);
    for (const [name, i] of SIDES) {
      if (i === 2 && p[2] == null) continue;
      const lo = this.lim.min[i] - r[i], hi = r[i] - this.lim.max[i], by = Math.max(lo, hi); if (!(by > 0.0005)) continue;
      const side = name + (lo > hi ? '-' : '+'), o = { side, axis: name, by, to: r[i], limit: lo > hi ? this.lim.min[i] : this.lim.max[i], x: p[0], y: p[1], z: p[2] || 0, skew: Math.abs(r[i] - p[i]) };
      if (!this.first) this.first = o; if (!this.over[side] || by > this.over[side].by) this.over[side] = o;
    }
  }
  /** null when everything fits, else a sentence about where it stops and what to do. */
  verdict() {
    const f = this.first; if (!f) return null; const w = this.over[f.side], n = (v) => String(+v.toFixed(Math.abs(v) < 1 ? 3 : 1)), up = (v) => (Math.ceil(v * 10 + 1e-6) / 10 + 0.5).toFixed(1);
    const way = { 'X-': 'to the right', 'X+': 'to the left', 'Y-': 'to the back', 'Y+': 'to the front' }[f.side];
    return { side: f.side, z: f.z, text: 'It will stop with "Move out of range" at a height of ' + n(f.z) + ' mm: there ' + f.axis + ' must go to ' + n(f.to) + ' mm, and the printer ends at ' + n(f.limit) + ' mm. ' + (f.skew > 0.05 && f.axis !== 'Z' ? 'Skew correction moves that place by ' + f.skew.toFixed(1) + ' mm, which the slicer does not know. ' : '') + (way ? 'Cancel it, move the parts at least ' + up(w.by) + ' mm ' + way + ' in the slicer, and print again.' : 'The print is too high for this printer.') };
  }
}
/** Klipper keeps its settings in small letters, so names are compared that way.
 * What VoronCAM needs to know from Klipper's settings: skew profiles, which one the macros load, and whether the start macro takes SOAK. */
function facts(settings, start) {
  const s = settings || {}, skews = {}; for (const [k, v] of Object.entries(s)) { const m = /^skew_correction (.+)$/.exec(k); if (m && v) skews[m[1].toLowerCase()] = { xy: +v.xy_skew || 0, xz: +v.xz_skew || 0, yz: +v.yz_skew || 0 }; }
  const macros = Object.entries(s).filter(([k, v]) => /^gcode_macro /i.test(k) && v && typeof v.gcode === 'string').map(([k, v]) => [k.slice(12).toUpperCase(), v.gcode]), name = String(start || 'PRINT_START').split(' ')[0].toUpperCase(), load = (t) => { const m = /^\s*SKEW_PROFILE\s+.*?LOAD="?([^\s"]+)/im.exec(t); return m ? m[1] : ''; };
  const own = macros.find((m) => m[0] === name), ps = own || macros.find((m) => m[0] === 'PRINT_START'), loads = (ps && load(ps[1])) || macros.map((m) => load(m[1])).find(Boolean) || '';
  return { skews, loads: skews[loads.toLowerCase()] ? loads.toLowerCase() : '', soak: !!(own && /params\.SOAK\b/i.test(own[1])) };
}
module.exports = { Reach, facts };
