/*
 * The filament library: every tuned value of every filament, with its unit, where it came from, and when.
 * A test starts from these values and puts its result back. When an early value changes, the later ones
 * that were found with it are marked, because they may no longer be right.
 */
'use strict';
const path = require('path'), crypto = require('crypto');
const { writeAtomic, readJson } = require('./store');
class FilamentError extends Error {}
const no = (m) => { throw new FilamentError(m); };

/** In the order in which they are tuned. needs: the values that this one depends on. */
const FIELDS = {
  temp: { name: 'Nozzle temperature', unit: '°C', lim: [180, 300], digits: 0, where: 'Filament settings > Filament > Print temperature > Nozzle' },
  bed: { name: 'Bed temperature', unit: '°C', lim: [0, 120], digits: 0, where: 'Filament settings > Filament > Bed temperature' },
  mvs: { name: 'Max volumetric speed', unit: 'mm³/s', lim: [1, 60], digits: 1, where: 'Filament settings > Filament > Volumetric speed limitation', needs: ['temp'] },
  first: { name: 'First layer height change', unit: 'mm', lim: [-0.3, 0.3], digits: 3, sign: true, where: 'Printer settings > Basic information > Z offset. Add it to the value that is there', needs: ['temp', 'bed'] },
  pa: { name: 'Pressure advance', unit: 's', lim: [0, 1], digits: 4, where: 'Filament settings > Filament > Enable pressure advance', needs: ['temp'] },
  flow: { name: 'Flow ratio', unit: '×', lim: [0.5, 1.5], digits: 3, where: 'Filament settings > Filament > Flow ratio', needs: ['temp', 'pa'] },
  cfan: { name: 'Part cooling fan', unit: '%', lim: [0, 100], digits: 0, where: 'Filament settings > Cooling > Min and max fan speed threshold. The same number in both keeps the fan steady', needs: ['temp'] },
  ltime: { name: 'Minimum layer time', unit: 's', lim: [1, 60], digits: 0, where: 'Filament settings > Cooling > Max fan speed threshold, Layer time. Turn on Slow printing down for better layer cooling', needs: ['temp', 'cfan'] },
  retract: { name: 'Retraction length', unit: 'mm', lim: [0, 6], digits: 2, where: 'Filament settings > Setting Overrides > Retraction > Length', needs: ['temp', 'pa', 'flow'] },
  rspeed: { name: 'Retraction speed', unit: 'mm/s', lim: [10, 100], digits: 0, where: 'Filament settings > Setting Overrides > Retraction > Retraction speed' },
  bfan: { name: 'Bridge fan', unit: '%', lim: [0, 100], digits: 0, where: 'Filament settings > Cooling > fan speed for overhangs and bridges', needs: ['temp'] },
  bspeed: { name: 'Bridge speed', unit: 'mm/s', lim: [5, 150], digits: 0, where: 'Process settings > Speed > Bridge, external', needs: ['temp', 'bfan'] },
  bflow: { name: 'Bridge flow', unit: '×', lim: [0.4, 1.6], digits: 2, where: 'Process settings > Quality > Bridging > Bridge flow ratio', needs: ['temp', 'flow', 'bfan', 'bspeed'] },
  shrink: { name: 'Shrinkage (XY)', unit: '%', lim: [90, 105], digits: 2, where: 'Filament settings > Filament > Shrinkage (XY). 100 % means no shrinkage', needs: ['temp', 'bed', 'cfan'] },
  xyc: { name: 'Outline correction', unit: 'mm', lim: [-0.5, 0.5], digits: 3, sign: true, where: 'Process settings > Quality > Precision > X-Y contour compensation. For X-Y hole compensation, enter it with the opposite sign', needs: ['flow', 'pa'] },
  gap: { name: 'Gap for a sliding fit', unit: 'mm', lim: [0, 1], digits: 2, where: 'no setting. Leave this much on every side between two parts when you design them', needs: ['flow', 'shrink', 'xyc'] },
};
/** Only to begin with. The label on the spool and the tests know better. */
const MATERIALS = { PLA: [215, 60], PETG: [240, 80], ABS: [250, 100], ASA: [255, 105], TPU: [225, 45], PC: [275, 110], PA: [265, 90], PCTG: [255, 80], HIPS: [235, 95] };
const guess = (s) => (/\b(PETG|PCTG|PLA|ABS|ASA|TPU|HIPS|PC|PA)(?![a-z])/i.exec(String(s || '').replace(/_/g, ' ')) || ['', ''])[1].toUpperCase();
const text = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const label = (f) => [f.brand, f.name || f.material, f.color].filter(Boolean).join(' ') || 'Filament';
const clean = (k, v) => { const f = FIELDS[k], n = typeof v === 'number' ? v : parseFloat(v); if (!Number.isFinite(n) || n < f.lim[0] || n > f.lim[1]) no(f.name + ' must be between ' + f.lim[0] + ' and ' + f.lim[1] + ' ' + f.unit); return +n.toFixed(f.digits); };

function open(dir, runs = []) {
  const file = path.join(dir, 'filaments.json'); let d = readJson(file, null); const save = () => writeAtomic(file, JSON.stringify(d));
  /** What later steps need to look at again. */
  const stale = (f, k) => { const v = f.values[k]; return v ? (FIELDS[k].needs || []).filter((n) => f.values[n] && f.values[n].changed > v.at) : []; };
  const put = (f, k, v, o) => { const was = f.values[k], at = o.at || Date.now(); f.values[k] = { v, at, changed: was && was.v === v ? was.changed : at, from: o.from, run: o.run || null, note: o.note || '' }; };
  const api = {
    get current() { return d.current && api.get(d.current) ? d.current : ''; },
    get: (id) => d.list.find((f) => f.id === id) || null,
    label,
    view: () => ({ fields: FIELDS, materials: MATERIALS, current: api.current, list: d.list.map((f) => Object.assign({}, f, { label: label(f), stale: Object.fromEntries(Object.keys(f.values).map((k) => [k, stale(f, k)]).filter((x) => x[1].length)) })).sort((a, b) => a.label.localeCompare(b.label)) }),
    use(id) { if (id && !api.get(id)) no('That filament is not in the library'); d.current = id || ''; save(); },
    /** b: { id?, brand, material, name, color, note, values: { key: number or '' } }. Only values that differ are touched. */
    put(b) {
      const old = b.id ? api.get(b.id) : null; if (b.id && !old) no('That filament is not in the library'); if (!old && d.list.length >= 300) no('The library is full');
      const f = old ? JSON.parse(JSON.stringify(old)) : { id: crypto.randomBytes(5).toString('hex'), at: Date.now(), values: {} };
      for (const [k, n] of [['brand', 40], ['material', 20], ['name', 60], ['color', 40], ['note', 500]]) if (b[k] !== undefined || !old) f[k] = text(b[k], n);
      if (!f.material && !f.name) no('Enter the material or the name'); if (d.list.some((x) => x.id !== f.id && label(x).toLowerCase() === label(f).toLowerCase())) no('The library already has ' + label(f));
      const at = Date.now(), from = ['hand', 'print', 'start', 'copy'].includes(b.from) ? b.from : 'hand';
      for (const [k, v] of Object.entries(b.values && typeof b.values === 'object' ? b.values : {})) { if (!Object.prototype.hasOwnProperty.call(FIELDS, k)) no('Unknown value'); if (v === '' || v === null) { delete f.values[k]; continue; } const n = clean(k, v); if (!f.values[k] || f.values[k].v !== n) put(f, k, n, { at, from }); }
      if (old) d.list[d.list.indexOf(old)] = f; else { d.list.push(f); d.current = f.id; } save(); return f;
    },
    /** The result of a test. */
    result(id, k, v, run, note) { const f = api.get(id); if (!f) return false; put(f, k, clean(k, v), { from: 'test', run, note }); save(); return true; },
    /** You checked a marked value and it is still right. */
    fine(id, k) { const f = api.get(id), v = f && f.values[k]; if (!v) no('That value is not here'); v.at = Date.now(); save(); },
    remove(id) { const f = api.get(id); if (!f) no('That filament is not in the library'); d.list = d.list.filter((x) => x !== f); if (d.current === id) d.current = ''; save(); },
  };
  if (!d || !Array.isArray(d.list)) { // the first time: from the tests that were made before there was a library
    d = { list: [], current: '' };
    for (const r of runs.filter((x) => x.filament && typeof x.chosen === 'number' && x.test !== 'aim').sort((a, b) => a.at - b.at)) {
      const name = text(String(r.filament).replace(/ @.*$/, ''), 60) || 'Filament'; let f = d.list.find((x) => x.name.toLowerCase() === name.toLowerCase()); if (!f) d.list.push(f = { id: crypto.randomBytes(5).toString('hex'), at: r.at, brand: '', material: guess(name), name, color: '', note: '', values: {} });
      try { for (const k of ['temp', 'bed']) if (r[k] != null) { const n = clean(k, r[k]); if (!f.values[k] || f.values[k].v !== n) put(f, k, n, { at: r.at - 1, from: 'print' }); } put(f, r.test, clean(r.test, r.test === 'flow' ? (r.flow || 1) * r.chosen : r.chosen), { at: r.at, from: 'test', run: r.id }); } catch (e) { /* an odd old value */ }
      r.fid = f.id; d.current = f.id;
    }
    save();
  }
  return api;
}
/** Values for a new entry from what the slicer wrote into a print. */
function fromSlicer(s, meta) {
  const one = (k) => { const v = parseFloat(String(s[k] == null ? '' : s[k]).split(',')[0]); return Number.isFinite(v) ? v : null; }, o = { temp: meta.extr || one('nozzle_temperature'), bed: meta.bed || null, mvs: one('filament_max_volumetric_speed'), flow: one('filament_flow_ratio'), pa: /^1/.test(s.enable_pressure_advance || '') ? one('pressure_advance') : null, retract: one('filament_retraction_length') != null ? one('filament_retraction_length') : one('retraction_length'), rspeed: one('filament_retraction_speed') != null ? one('filament_retraction_speed') : one('retraction_speed'), bfan: one('overhang_fan_speed'), bspeed: one('bridge_speed'), bflow: one('bridge_flow'), cfan: one('fan_max_speed'), ltime: one('slow_down_layer_time'), shrink: one('filament_shrink'), xyc: one('xy_contour_compensation') }, out = {};
  for (const [k, v] of Object.entries(o)) { if (v == null) continue; try { out[k] = clean(k, v); } catch (e) { /* not usable */ } } return out;
}
module.exports = { open, FIELDS, MATERIALS, FilamentError, guess, fromSlicer, label };
