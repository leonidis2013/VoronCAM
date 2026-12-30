/*
 * How the printer itself did during a print: gantry leveling, probe, bed mesh, temperatures,
 * timing, motion, electronics. Built from the console and one sample every two seconds.
 */
'use strict';
const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

/** lines: [{ time (s), message }] of Klipper's console */
function fromConsole(lines) {
  const probes = [], passes = [], errors = [];
  let mode = 'gantry', meshStart = 0, meshEnd = 0, adjust = null, group = [], gStart = 0, soak = null, lastTol = null, runs = 0;
  const flush = (to) => { if (group.length) probes.push({ to, z: group.map((g) => g.z), t: group[0].t, x: group[0].x, y: group[0].y }); group = []; };
  for (const l of lines) {
    const m = String(l.message || ''); let q;
    if ((q = /probe: at (-?[\d.]+),(-?[\d.]+) bed will contact at z=(-?[\d.]+)/.exec(m) || /probe at (-?[\d.]+),(-?[\d.]+) is z=(-?[\d.]+)/.exec(m))) {
      const p = { x: +q[1], y: +q[2], z: +q[3], t: l.time };
      if (group.length && (Math.abs(group[0].x - p.x) > 0.5 || Math.abs(group[0].y - p.y) > 0.5)) flush(mode);
      if (mode === 'gantry' && !gStart) gStart = l.time;
      if (mode === 'mesh' && !meshStart) meshStart = l.time;
      group.push(p);
    } else if (/Making the following (Z|gantry) adjustments/i.test(m) || /stepper_z = -?[\d.]+/.test(m)) {
      const a = {}; for (const x of m.matchAll(/(stepper_z\d*) = (-?[\d.]+)/g)) a[x[1]] = +x[2];
      if (Object.keys(a).length) adjust = a;
    } else if ((q = /Retries: (\d+)\/(\d+) Probed points range: ([\d.]+) tolerance: ([\d.]+)/.exec(m))) {
      flush('gantry');
      if (lastTol !== null && (+q[4] !== lastTol || +q[1] === 0)) runs++;
      lastTol = +q[4];
      passes.push({ t: l.time, range: +q[3], tolerance: +q[4], retry: +q[1], adjust }); adjust = null;
    } else if (/mesh bounds|Generating new points|bed_mesh: generated points|Adapted probe count|Original mesh bounds/i.test(m)) { flush(mode); mode = 'mesh'; meshStart = 0; meshEnd = 0; } else if (/Mesh Bed Leveling Complete/i.test(m)) { flush('mesh'); meshEnd = l.time; mode = 'gantry'; } else if ((q = /Heat soak: (\d+) min$/i.exec(m)) && soak === null) soak = { minutes: +q[1], start: l.time }; else if (/heat soak complete/i.test(m) && soak) soak.end = l.time;
    else if (/^!! /.test(m)) errors.push({ t: l.time, text: m.slice(3, 300) });
  }
  flush(mode);
  const spread = (list) => {
    const s = list.filter((p) => p.z.length > 1).map((p) => Math.max(...p.z) - Math.min(...p.z));
    return s.length ? { points: s.length, samples: list.reduce((a, p) => a + p.z.length, 0), avg: r3(s.reduce((a, b) => a + b, 0) / s.length), worst: r3(Math.max(...s)) } : null;
  };
  return {
    gantry: passes.length ? { passes: passes.length, before: r3(passes[0].range), after: r3(passes[passes.length - 1].range), tolerance: passes[passes.length - 1].tolerance,
      ok: passes[passes.length - 1].range <= passes[passes.length - 1].tolerance, seconds: gStart ? Math.round(passes[passes.length - 1].t - gStart) : null,
      list: passes.map((p) => ({ range: r3(p.range), adjust: p.adjust })), biggestMove: passes[0].adjust ? r3(Math.max(...Object.values(passes[0].adjust).map(Math.abs))) : null } : null,
    probe: spread(probes), probeMesh: spread(probes.filter((p) => p.to === 'mesh')),
    meshSeconds: meshStart && meshEnd ? Math.round(meshEnd - meshStart) : null,
    soak: soak ? { minutes: soak.minutes, done: !!soak.end } : null,
    errors: errors.slice(-20),
  };
}

/** Klipper's bed_mesh object */
function mesh(b) {
  const m = b && b.probed_matrix;
  if (!m || !m.length || !m[0].length) return null;
  const all = m.flat(), n = all.length, avg = all.reduce((a, c) => a + c, 0) / n, min = Math.min(...all), max = Math.max(...all);
  const row = (r) => m[r].reduce((a, c) => a + c, 0) / m[r].length, col = (c) => m.reduce((a, r) => a + r[c], 0) / m.length;
  return { profile: b.profile_name || '', nx: m[0].length, ny: m.length, min: r3(min), max: r3(max), range: r3(max - min), std: r3(Math.sqrt(all.reduce((a, c) => a + (c - avg) ** 2, 0) / n)),
    tiltX: r3(col(m[0].length - 1) - col(0)), tiltY: r3(row(m.length - 1) - row(0)), area: [b.mesh_min, b.mesh_max], matrix: m.map((r) => r.map(r3)) };
}

const HOT_BAND = 3, BED_BAND = 2;
/** Gathers samples while a print runs. State can be saved and loaded, so a restart does not lose it. */
class Collector {
  constructor(saved) { this.d = saved || { n: 0, heat: {}, sens: {}, speed: { sum: 0, n: 0, max: 0 }, flow: { sum: 0, n: 0, max: 0 }, load: { max: 0, sum: 0, n: 0 }, mem: null, first: {}, last: {}, drv: {}, layers: [], paused: 0, pauses: 0, printStart: 0, speedFactor: [1, 1], flowFactor: [1, 1], homedLost: 0, stalls0: null, stalls: 0 }; }
  /** s: Klipper status; t: seconds since the recording began; dt: seconds since the last sample */
  add(s, t, dt, layer) {
    const d = this.d; d.n++;
    const ps = s.print_stats || {}, printing = ps.state === 'printing' && ps.print_duration > 0;
    if (printing && !d.printStart) d.printStart = t;
    if (ps.state === 'paused') { if (d.was !== 'paused') d.pauses++; d.paused += dt; }
    d.was = ps.state;
    for (const [k, v] of Object.entries(s)) {
      if (!v || typeof v.temperature !== 'number') continue;
      if (typeof v.target === 'number') {
        const h = d.heat[k] = d.heat[k] || { target: 0, since: 0, start: null, reach: null, max: 0, n: 0, sum: 0, sq: 0, lo: 1e9, hi: -1e9, out: 0, pw: 0, heatUp: null, over: 0, steady: 0 };
        if (v.target !== h.target) { h.target = v.target; h.since = t; h.start = v.temperature; h.reach = null; h.steady = 0; }
        h.max = Math.max(h.max, v.temperature);
        if (v.target > 0) {
          const e = v.temperature - v.target;
          if (h.reach === null && e >= -1) { h.reach = t; if (v.target - h.start > 20) h.heatUp = { from: Math.round(h.start), to: v.target, seconds: Math.round(t - h.since) }; }
          if (h.reach !== null && t - h.reach < 90 && h.heatUp && h.heatUp.to === v.target) h.over = Math.max(h.over, e);
          // steady: some time after it got there, and only while printing
          if (h.reach !== null && t - h.reach > 45 && printing) {
            h.n++; h.sum += e; h.sq += e * e; h.lo = Math.min(h.lo, e); h.hi = Math.max(h.hi, e); h.pw += v.power || 0; h.steady = v.target;
            if (Math.abs(e) > (k === 'heater_bed' ? BED_BAND : HOT_BAND)) h.out += dt;
          }
        }
      } else {
        const x = d.sens[k] = d.sens[k] || { lo: 1e9, hi: -1e9, sum: 0, n: 0 };
        x.lo = Math.min(x.lo, v.temperature); x.hi = Math.max(x.hi, v.temperature); x.sum += v.temperature; x.n++;
      }
    }
    const mr = s.motion_report;
    if (printing && mr && mr.live_velocity > 1) {
      d.speed.sum += mr.live_velocity; d.speed.n++; d.speed.max = Math.max(d.speed.max, mr.live_velocity);
      if (mr.live_extruder_velocity > 0.05) { const f = mr.live_extruder_velocity * 2.405; d.flow.sum += f; d.flow.n++; if (f < 60) d.flow.max = Math.max(d.flow.max, f); }
    }
    const gm = s.gcode_move;
    if (gm && printing) { d.speedFactor = [Math.min(d.speedFactor[0], gm.speed_factor), Math.max(d.speedFactor[1], gm.speed_factor)]; d.flowFactor = [Math.min(d.flowFactor[0], gm.extrude_factor), Math.max(d.flowFactor[1], gm.extrude_factor)]; if (gm.homing_origin) d.zOffset = r3(gm.homing_origin[2]); }
    if (s.system_stats) { const y = s.system_stats; d.load.max = Math.max(d.load.max, y.sysload); d.load.sum += y.sysload; d.load.n++; d.mem = d.mem === null ? y.memavail : Math.min(d.mem, y.memavail); }
    if (s.toolhead) { if (d.stalls0 === null) d.stalls0 = s.toolhead.stalls || 0; d.stalls = Math.max(0, (s.toolhead.stalls || 0) - d.stalls0); if (printing && !/xyz/.test(s.toolhead.homed_axes || '')) d.homedLost++; }
    if (s.extruder && s.extruder.pressure_advance != null) d.pa = s.extruder.pressure_advance;
    for (const [k, v] of Object.entries(s)) {
      const c = /^mcu/.test(k) && v && v.last_stats ? { retransmit: v.last_stats.bytes_retransmit, invalid: v.last_stats.bytes_invalid } : /^canbus_stats /.test(k) && v ? { retries: v.tx_retries, errors: (v.rx_error || 0) + (v.tx_error || 0) } : null;
      if (c) { for (const [n, x] of Object.entries(c)) { if (typeof x !== 'number') continue; const id = k + '|' + n; if (d.first[id] === undefined || x < d.last[id]) d.first[id] = x - (d.first[id] === undefined ? 0 : (d.last[id] - d.first[id])); d.last[id] = x; } if (v.last_stats && v.last_stats.mcu_awake != null) d.last[k + '|awake'] = Math.max(d.last[k + '|awake'] || 0, v.last_stats.mcu_awake); }
      if (/^tmc/.test(k) && v && v.drv_status) for (const [f, x] of Object.entries(v.drv_status)) if (x && /^(ot|otpw|s2ga|s2gb|s2vsa|s2vsb|uv_cp|t1\d\d)$/.test(f)) { d.drv[k] = d.drv[k] || {}; d.drv[k][f] = (d.drv[k][f] || 0) + 1; }
      if (/^tmc/.test(k) && v && typeof v.temperature === 'number') { const x = d.sens[k] = d.sens[k] || { lo: 1e9, hi: -1e9, sum: 0, n: 0 }; x.lo = Math.min(x.lo, v.temperature); x.hi = Math.max(x.hi, v.temperature); x.sum += v.temperature; x.n++; }
    }
    if (printing && layer && (!d.layers.length || layer > d.layers[d.layers.length - 1][0])) { if (d.layers.length < 20000) d.layers.push([layer, Math.round(t)]); }
  }
  report(meta, stats, bedMesh, con) {
    const d = this.d, c = con ? fromConsole(con) : {}, m = mesh(bedMesh), heat = {};
    for (const [k, h] of Object.entries(d.heat)) {
      if (!h.max || (!h.n && !h.heatUp)) continue;
      const avg = h.n ? h.sum / h.n : null;
      heat[k] = { target: h.steady || h.target, avgError: r3(avg), std: h.n ? r3(Math.sqrt(Math.max(0, h.sq / h.n - avg * avg))) : null, low: h.n ? r1(h.lo) : null, high: h.n ? r1(h.hi) : null, outside: Math.round(h.out), power: h.n ? Math.round(h.pw / h.n * 100) : null, heatUp: h.heatUp, overshoot: h.heatUp ? r1(Math.max(0, h.over)) : null, max: r1(h.max) };
    }
    const sens = {}; for (const [k, x] of Object.entries(d.sens)) sens[k.replace(/^temperature_(sensor|host|fan) /, '')] = { low: r1(x.lo), high: r1(x.hi), avg: r1(x.sum / x.n) };
    const link = {}; for (const id of Object.keys(d.first)) { const [k, n] = id.split('|'); (link[k] = link[k] || {})[n] = d.last[id] - d.first[id]; }
    for (const id of Object.keys(d.last)) if (id.endsWith('|awake')) { const k = id.split('|')[0]; (link[k] = link[k] || {}).awake = r3(d.last[id]); }
    const times = []; for (let i = 1; i < d.layers.length; i++) if (d.layers[i][0] === d.layers[i - 1][0] + 1) times.push([d.layers[i - 1][0], d.layers[i][1] - d.layers[i - 1][1]]);
    const sorted = times.slice().sort((a, b) => a[1] - b[1]);
    const out = {
      time: { total: Math.round((stats && stats.total_duration) || 0), printing: Math.round((stats && stats.print_duration) || 0), estimate: meta && meta.estimated_time ? Math.round(meta.estimated_time) : null, prep: d.printStart ? Math.round(d.printStart) : null, paused: Math.round(d.paused), pauses: d.pauses, soak: c.soak || null },
      gantry: c.gantry || null, probe: c.probe || null, mesh: m ? Object.assign(m, { seconds: c.meshSeconds || null, probe: c.probeMesh || null }) : null,
      heat, sensors: sens,
      motion: { avgSpeed: d.speed.n ? Math.round(d.speed.sum / d.speed.n) : null, maxSpeed: Math.round(d.speed.max), avgFlow: d.flow.n ? r1(d.flow.sum / d.flow.n) : null, maxFlow: r1(d.flow.max), speedFactor: d.speedFactor, flowFactor: d.flowFactor, zOffset: d.zOffset, pressureAdvance: d.pa, stalls: d.stalls },
      layers: { seen: d.layers.length, average: times.length ? r1(times.reduce((a, x) => a + x[1], 0) / times.length) : null, shortest: sorted[0] || null, longest: sorted[sorted.length - 1] || null },
      filament: { usedM: stats ? r1(stats.filament_used / 1000 * 10) / 10 : null, planM: meta && meta.filament_total ? r1(meta.filament_total / 1000 * 10) / 10 : null, planG: meta && meta.filament_weight_total ? r1(meta.filament_weight_total) : null },
      electronics: { link, load: { avg: d.load.n ? r1(d.load.sum / d.load.n) : null, max: r1(d.load.max) }, memFreeMB: d.mem === null ? null : Math.round(d.mem / 1024), drivers: d.drv, homedLost: d.homedLost },
      errors: c.errors || [],
    };
    out.notes = notes(out);
    return out;
  }
}

/** Plain-language findings. good: true | false | null (just worth knowing) */
function notes(p) {
  const n = [], add = (good, text) => n.push({ good, text });
  const g = p.gantry, mm = (v) => v.toFixed(3) + ' mm';
  if (g) {
    if (!g.ok) add(false, 'The gantry did not reach its leveling tolerance (' + mm(g.after) + ', wanted ' + mm(g.tolerance) + ').');
    else add(true, 'Gantry leveled to ' + mm(g.after) + ' in ' + g.passes + ' pass' + (g.passes === 1 ? '' : 'es') + '.');
    if (g.before > 3) add(null, 'The gantry was ' + g.before.toFixed(1) + ' mm out of level before leveling. If that happens after every power-off it is normal; if it grows during use, check the Z belts.');
    if (g.passes >= 6) add(false, 'Leveling took ' + g.passes + ' passes. Loose Z belts, a loose probe or a moving bed are the usual causes.');
  }
  if (p.probe && p.probe.points >= 3) add(p.probe.worst > 0.015 ? false : p.probe.avg <= 0.006 ? true : null, 'Probe repeats within ' + mm(p.probe.avg) + ' on average, ' + mm(p.probe.worst) + ' at worst.');
  if (p.mesh) add(p.mesh.range > 0.4 ? false : p.mesh.range <= 0.2 ? true : null, 'The bed varies ' + mm(p.mesh.range) + ' over the mesh.');
  for (const [k, h] of Object.entries(p.heat)) {
    if (h.std === null) continue;
    const bed = k === 'heater_bed', name = bed ? 'Bed' : k === 'extruder' ? 'Hotend' : k;
    if (h.outside > 20) add(false, name + ' was more than ' + (bed ? BED_BAND : HOT_BAND) + ' °C off target for ' + h.outside + ' s.');
    else if (h.std > (bed ? 0.8 : 1)) add(false, name + ' temperature swings (±' + h.std.toFixed(1) + ' °C). A PID tune may help.');
    else add(true, name + ' held ' + h.target + ' °C within ±' + Math.max(0.1, h.std).toFixed(1) + ' °C.');
    if (h.power > 90) add(false, name + ' needed ' + h.power + '% power on average, so it has almost nothing in reserve.');
    if (h.overshoot > 8) add(null, name + ' overshot by ' + h.overshoot + ' °C while heating up.');
  }
  const e = p.electronics;
  let bad = 0; for (const l of Object.values(e.link)) bad += (l.retransmit || 0) + (l.invalid || 0);
  if (Object.keys(e.link).length) add(bad > 200 ? false : bad ? null : true, bad ? bad + ' bytes had to be sent again between the Pi and the boards.' + (bad > 200 ? ' Check the CAN wiring.' : '') : 'No communication errors between the Pi and the boards.');
  for (const [k, f] of Object.entries(e.drivers)) add(false, k.replace(/^tmc\d+ /, 'Driver ') + ' reported ' + (f.ot || f.otpw ? 'overheating' : 'a fault (' + Object.keys(f).join(', ') + ')') + '.');
  if (e.homedLost) add(false, 'The printer lost its position during the print.');
  const t = p.time;
  if (t.estimate && t.printing > 600 && Math.abs(t.printing / t.estimate - 1) > 0.15) add(null, 'Printing took ' + Math.abs(Math.round((t.printing / t.estimate - 1) * 100)) + '% ' + (t.printing > t.estimate ? 'longer' : 'less time') + ' than the slicer estimated.');
  if (t.pauses) add(null, 'Paused ' + t.pauses + ' time' + (t.pauses === 1 ? '' : 's') + ', ' + Math.round(t.paused / 60) + ' min in total.');
  for (const x of p.errors.slice(-3)) add(false, 'Klipper: ' + x.text);
  return n;
}
module.exports = { fromConsole, mesh, Collector, notes };
