/*
 * Everything that can be drawn as a pen in a graph, with a name and a unit. The same names are used
 * live and in recordings. "k:object|field" is any other number Klipper knows.
 */
'use strict';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const r = (v, n = 100) => (v === null ? null : Math.round(v * n) / n);
const CHECKS = { failure: 'Failed print', firstLayer: 'First layer', runout: 'Filament', nozzle: 'Nozzle', camera: 'Cameras' };
const RAW = /^k:([A-Za-z0-9_ .-]{1,80})\|([A-Za-z0-9_]{1,60}(?:\.[A-Za-z0-9_]{1,60}){0,3})$/;
const KEY = /^[a-z]{1,2}:[A-Za-z0-9_ .-]{1,80}$/;
const validKey = (k) => typeof k === 'string' && (KEY.test(k) || RAW.test(k));

const nice = (k) => k === 'extruder' ? 'Hotend' : k === 'heater_bed' ? 'Bed' : k.replace(/^(temperature_(sensor|host|fan)|heater_generic|heater_fan|controller_fan|fan_generic|mcu|canbus_stats|tmc\d+) /, '');

/** s: Klipper's status; x: what VoronCAM knows itself. Returns [{ key, name, unit, group, value }] */
function all(s, x, raws) {
  const out = [], add = (key, name, unit, group, value) => { value = num(value); if (value !== null) out.push({ key, name, unit, group, value: r(value, unit === '' ? 1000 : 100) }); };
  for (const [k, v] of Object.entries(s)) {
    if (!v || typeof v !== 'object') continue;
    if (typeof v.temperature === 'number' && !(k.startsWith('temperature_host ') && s['temperature_sensor ' + k.slice(17)])) {
      const tm = k.startsWith('tmc');
      add('t:' + k, nice(k) + (tm ? ' driver' : ''), '°C', 'Temperatures', v.temperature);
      if (typeof v.target === 'number') add('g:' + k, nice(k) + ' target', '°C', 'Temperatures', v.target);
      if (typeof v.power === 'number') add('w:' + k, nice(k) + ' power', '%', 'Heater power', v.power * 100);
    }
    if (/^(fan|heater_fan .+|controller_fan .+|fan_generic .+)$/.test(k)) add('f:' + k, k === 'fan' ? 'Part fan' : nice(k), '%', 'Fans', (v.speed || 0) * 100);
    if (/^mcu/.test(k) && v.last_stats) { add('a:' + k, (k === 'mcu' ? 'Main board' : nice(k)) + ' busy', '%', 'Electronics', v.last_stats.mcu_awake * 100); add('e:' + k, (k === 'mcu' ? 'Main board' : nice(k)) + ' resent bytes', 'bytes', 'Electronics', v.last_stats.bytes_retransmit); }
    if (/^canbus_stats /.test(k)) add('c:' + k, 'CAN retries, ' + nice(k), 'retries', 'Electronics', v.tx_retries);
  }
  const m = s.motion_report || {}, p = m.live_position || [], g = s.gcode_move || {}, y = s.system_stats || {};
  add('m:speed', 'Speed', 'mm/s', 'Motion', m.live_velocity); add('m:flow', 'Flow', 'mm³/s', 'Motion', num(m.live_extruder_velocity) === null ? null : m.live_extruder_velocity * 2.405);
  add('m:x', 'X position', 'mm', 'Motion', p[0]); add('m:y', 'Y position', 'mm', 'Motion', p[1]); add('m:z', 'Z position', 'mm', 'Motion', p[2]);
  add('m:sf', 'Speed setting', '%', 'Motion', num(g.speed_factor) === null ? null : g.speed_factor * 100); add('m:ff', 'Flow setting', '%', 'Motion', num(g.extrude_factor) === null ? null : g.extrude_factor * 100);
  add('j:layer', 'Layer', 'layer', 'Print', x.layer); add('j:done', 'Progress', '%', 'Print', x.progress);
  add('s:load', 'Computer load', '', 'Electronics', y.sysload); add('s:mem', 'Free memory', 'MB', 'Electronics', num(y.memavail) === null ? null : y.memavail / 1024);
  for (const [k, n] of Object.entries(CHECKS)) add('r:' + k, n + ' worry', '%', 'Checks', x.risk ? x.risk[k] : null);
  add('r:detector', 'Detector score', '%', 'Checks', x.detector); add('r:view', 'Nozzle view match', '%', 'Checks', x.like);
  for (const [k, v] of Object.entries(x.fps || {})) add('v:' + k, (k === 'overview' ? 'Main' : 'Nozzle') + ' camera pictures', 'fps', 'Checks', v);
  for (const k of raws || []) { const q = RAW.exec(k); if (!q) continue; let v = s[q[1]]; for (const f of q[2].split('.')) v = v == null ? null : v[f]; add(k, q[1].replace(/^\w+ /, '') + ' ' + q[2], '', 'Other Klipper values', v === true ? 1 : v === false ? 0 : v); }
  return out;
}

/** Fields that every recording has had from the start, by column. */
const COLUMNS = { 'j:layer': 1, 'm:z': 2, 'm:x': 3, 'm:y': 4, 't:extruder': 5, 'g:extruder': 6, 't:heater_bed': 7, 'g:heater_bed': 8, 'j:done': 9, 'm:speed': 10, 'm:flow': 11 };

/** At most about n points, keeping the peaks: the lowest and highest of every stretch. */
function thin(pts, n) {
  if (pts.length <= n) return pts;
  const step = pts.length / (n / 2), out = [];
  for (let i = 0; i < pts.length; i += step) {
    const part = pts.slice(Math.floor(i), Math.max(Math.floor(i) + 1, Math.floor(i + step))); let lo = part[0], hi = part[0];
    for (const q of part) { if (q[1] < lo[1]) lo = q; if (q[1] > hi[1]) hi = q; }
    if (lo === hi) out.push(lo); else out.push(...(lo[0] < hi[0] ? [lo, hi] : [hi, lo]));
  }
  return out;
}
/** readings: rows of columns; values: rows of { t, v: { key: number } } */
function series(keys, readings, values, n) {
  const out = {};
  for (const k of keys) {
    const c = COLUMNS[k], pts = [];
    if (c !== undefined && readings.length) { for (const row of readings) if (typeof row[c] === 'number') pts.push([row[0], row[c]]); } else for (const row of values) if (typeof row.v[k] === 'number') pts.push([row.t, row.v[k]]);
    out[k] = thin(pts, n);
  }
  return out;
}
module.exports = { all, series, thin, validKey, RAW };
