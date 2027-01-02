/*
 * The heart: follows the printer, records, runs the checks at the right moments, and turns
 * worries into alerts and actions.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Camera } = require('./cameras');
const { Recorder, finish, timelapse } = require('./recorder');
const { Engine, replay, WARN, ACT } = require('./engine');
const image = require('./image');
const perf = require('./perf');
const channels = require('./channels');
const M = require('./measure');
const Scan = require('./scan');
const { Reach, facts } = require('./limits');
const { explain } = require('./explain');

const TITLES = {
  failure: ['The print may be going wrong', 'The print has failed'],
  firstLayer: ['The first layer is not sticking well', 'The first layer is failing'],
  runout: ['Filament may have run out', 'Filament has run out'],
  nozzle: ['Something looks off at the nozzle', 'The nozzle needs a look now'],
  camera: ['A camera needs attention', 'A camera needs attention'],
  bed: ['Something is on the bed', 'Something is on the bed'],
};
const TEMPS = /^(extruder\d*|heater_bed|heater_generic .+|temperature_(sensor|fan|host) .+)$/;
const Way = require('./path');
const SCAN = 'gcode_macro _VORONCAM_SCAN'; // klipper/voroncam_scan.cfg
const OTHERS = /^(gcode_macro _VORONCAM_SCAN|print_stats|virtual_sdcard|motion_report|gcode_move|toolhead|system_stats|exclude_object|skew_correction|webhooks|display_status|filament_(switch|motion)_sensor .+|fan|(heater_fan|controller_fan|fan_generic) .+)$/;
const CAM = { failure: 'overview', bed: 'overview', firstLayer: 'nozzle', runout: 'nozzle', nozzle: 'nozzle' }; // which camera a check looks through
const SLOW = /^(mcu.*|canbus_stats .+|tmc\d+ .+)$/;

const BAD = ['gaps', 'lifting', 'not_sticking'];
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

class Monitor {
  constructor({ store, printer, ai, library, log }) {
    Object.assign(this, { store, printer, ai, library, log });
    this.cams = {};
    for (const id of ['overview', 'nozzle']) this.cams[id] = new Camera(id, () => { const c = store.cfg.cameras[id]; return { stream: printer.cameraUrl(c.stream), snapshot: printer.cameraUrl(c.snapshot) }; });
    this.engine = new Engine(store.cfg.checks);
    this.state = { online: false, error: '', klippy: '', status: 'offline', bed: 'unknown', bedAt: 0, bedReason: '' };
    this.s = {}; this.cur = null; this.alerts = []; this.next = {}; this.names = null; this.gray = {}; this.dots = [];
    this.refFile = path.join(store.dir, 'nozzle-ref.jpg');
    this.stopped = false; this.finishing = new Set(); this.slow = {}; this.ring = []; this.recent = [];
  }
  start() { this.recover(); this.loop(); this.house = setInterval(() => { try { this.library.tidy(); } catch (e) { this.log('cleanup: ' + e.message); } }, 600e3); }
  async stop() {
    this.stopped = true; clearInterval(this.house); clearTimeout(this.timer);
    if (this.cur) { await this.closeParts(); this.saveCur(); }
  }

  /* ---------- following the printer ---------- */
  async loop() {
    if (this.stopped) return;
    const t0 = Date.now();
    try { await this.tick(); } catch (e) { this.log('monitor: ' + (e.stack || e.message)); }
    if (!this.stopped) this.timer = setTimeout(() => this.loop(), Math.max(200, (this.cur ? 1000 : 3000) - (Date.now() - t0)));
  }
  async read() {
    if (!this.names || Date.now() - this.namesAt > 300e3) { this.names = await this.printer.objects(); this.namesAt = Date.now(); }
    const q = {}, slow = !this.slowAt || Date.now() - this.slowAt > 20e3;
    for (const n of this.names) if (TEMPS.test(n) || OTHERS.test(n) || (slow && SLOW.test(n))) q[n] = '';
    for (const k of this.rawPens()) { const o = channels.RAW.exec(k)[1]; if (this.names.includes(o)) q[o] = ''; }
    const s = await this.printer.query(q);
    if (slow) { this.slowAt = Date.now(); this.slow = Object.fromEntries(Object.entries(s).filter(([k]) => SLOW.test(k))); }
    return s;
  }
  rawPens() { const k = new Set(); for (const g of this.store.cfg.graphs) for (const p of g.pens) if (p.src.startsWith('k:')) k.add(p.src); return [...k]; }
  /** Every value that can be drawn, as it is now. */
  channels() {
    const c = this.cur, e = this.engine.s;
    return channels.all(Object.assign({}, this.slow, this.s), { layer: c ? c.layer : null, progress: c ? this.progress() * 100 : null, risk: c ? Object.fromEntries(Object.entries(e).map(([k, v]) => [k, v.at ? v.risk * 100 : null])) : null, detector: c && this.boxes && Date.now() - this.boxes.at < 60e3 ? this.boxes.p * 100 : null, like: c && e.nozzle.like != null ? e.nozzle.like * 100 : null, fps: Object.fromEntries(Object.entries(this.cams).filter(([, x]) => x.fresh()).map(([k, x]) => [k, x.fps])) }, this.rawPens());
  }
  sample() {
    const now = Date.now(), last = this.ring.length ? this.ring[this.ring.length - 1].t : 0; if (now - last < 1900) return;
    const v = {}; for (const x of this.channels()) v[x.key] = x.value;
    this.ring.push({ t: now, v }); while (this.ring.length && this.ring[0].t < now - 2 * 3600e3) this.ring.shift();
    const c = this.cur; if (c && !c.crash && (!c.valuesAt || now - c.valuesAt > 9500)) { c.valuesAt = now; this.library.append(c.print, 'values', { t: this.sec(), v }); }
  }
  async tick() {
    if (!this.printer.configured()) { Object.assign(this.state, { online: false, status: 'not set up', error: '' }); return; }
    let s = null, klippy = 'ready', why = '';
    try {
      s = await this.read();
      if (s.webhooks && s.webhooks.state !== 'ready') { klippy = s.webhooks.state; why = s.webhooks.state_message || ''; }
      Object.assign(this.state, { online: true, error: '' });
    } catch (e) {
      this.names = null;
      try { const i = await this.printer.get('/server/info'); klippy = i.klippy_state || 'disconnected'; Object.assign(this.state, { online: true, error: '' }); try { why = (await this.printer.get('/printer/info')).state_message || ''; } catch (x) { /* klipper is down */ } } catch (x) {
        Object.assign(this.state, { online: false, status: 'offline', error: e.message });
        if (this.cur) { this.cur.lost = this.cur.lost || Date.now(); if (Date.now() - this.cur.lost > 300e3) await this.finishPrint('lost', 'The printer stopped answering'); }
        return;
      }
    }
    this.state.klippy = klippy; if (klippy !== 'ready') this.factsAt = 0; else if (!this.factsAt || Date.now() - this.factsAt > 1800e3) { this.factsAt = Date.now(); this.bg('printer settings', () => this.readFacts()); }
    if (s) { this.s = s; this.sample(); }
    if (s && !this.cur && !['printing', 'paused'].includes((s.print_stats || {}).state)) this.msg = (s.display_status && s.display_status.message) || '';
    const ps = (s && s.print_stats) || {}, st = klippy !== 'ready' ? 'error' : ps.state || 'standby';
    this.state.status = klippy !== 'ready' ? 'klipper ' + klippy : st;
    if (this.cur) this.cur.lost = 0;

    if (klippy !== 'ready') {
      if (this.cur && !this.cur.crash) await this.crashed(klippy, why);
    } else if (['printing', 'paused'].includes(st)) {
      if (this.cur && (this.cur.print.file !== ps.filename || ps.total_duration + 20 < this.cur.lastTotal)) await this.finishPrint('interrupted', '');
      if (!this.cur) await this.begin(ps);
      if (this.cur) await this.during(s, st);
    } else if (this.cur) {
      const end = st === 'complete' ? 'completed' : st === 'cancelled' ? 'cancelled' : st === 'error' ? 'error' : 'interrupted';
      this.cur.stats = Object.assign({}, this.cur.stats, ps.filename ? { print_duration: ps.print_duration, total_duration: ps.total_duration, filament_used: ps.filament_used } : {});
      await this.finishPrint(end, ps.message || '');
    } else this.idle();
    this.timers();
  }

  /** Skew profiles and what the start macro understands. Read after every restart of Klipper, and now and then. */
  async readFacts() { const s = await this.printer.query({ configfile: 'settings' }); this.facts = facts(s.configfile && s.configfile.settings, this.store.cfg.tune.start); return this.facts; }

  /* ---------- a print from start to end ---------- */
  sec() { return Math.round((Date.now() - this.cur.t0) / 100) / 10; }
  async begin(ps) {
    let meta = {}; try { meta = await this.printer.metadata(ps.filename); } catch (e) { /* not scanned yet */ }
    this.engine = new Engine(this.store.cfg.checks);
    this.closeAlerts('bed', 'new print');
    // the same print from before a restart of VoronCAM goes on where it was
    const old = this.library.list().find((p) => !p.ended);
    let print, saved = null;
    if (old && old.file === ps.filename && old.lastTotal <= ps.total_duration + 5 && Math.abs(Date.now() - ps.total_duration * 1000 - old.started) < 600e3) { print = old; saved = old.perfState; this.log('Continuing the recording of ' + ps.filename); } else {
      if (old) await this.close(old, 'interrupted');
      print = this.library.create({ file: ps.filename, started: Date.now() - Math.min(ps.total_duration || 0, 15) * 1000, ended: 0, status: 'printing', material: meta.filament_type || '', filament: meta.filament_name || '', meta: { size: meta.size, layer_height: meta.layer_height, first_layer_height: meta.first_layer_height, layer_count: meta.layer_count, object_height: meta.object_height, estimated_time: meta.estimated_time, filament_total: meta.filament_total, filament_weight_total: meta.filament_weight_total, slicer: meta.slicer, nozzle: meta.nozzle_diameter, extr: meta.first_layer_extr_temp, bed: meta.first_layer_bed_temp },
        parts: [], alerts: [], events: [], keep: false, note: '', cause: '', fps: this.store.cfg.record.fps, ai: {}, marks: {} });
      print.t0 = Date.now();
    }
    this.dots = this.library.rows(print.id, 'checks').filter((r) => r.k === 'layer1' && r.x != null).map((r) => ({ x: r.x, y: r.y, a: r.adhesion, t: r.t }));
    this.cur = { print, meta: print.meta, t0: print.t0 || print.started, perf: new perf.Collector(saved), layer: print.layer || 0, lastTotal: 0, stats: {}, recs: [], tele: [], lastSample: 0, e0: null, consoleAt: 0, mesh: print.mesh || null, console: [], goesOn: !!saved };
    this.next = {}; this.gray = {}; this.recheckRef = false;
    if (!saved) this.readSlicer(this.cur).catch((e) => this.log('slicer settings: ' + e.message));
    this.readFile(this.cur).catch((e) => this.log('reading the print file: ' + e.message));
    this.event('start', 'Print started'); if (this.ai.hasVision) this.ai.warm().catch(() => {});
    for (const c of Object.values(this.cams)) if (c.configured) c.want('print', 60e3);
    if (!saved && !(ps.print_duration > 0) && !/^voroncam\//.test(ps.filename)) this.bg('bed', () => this.bedAtStart(this.cur));
    this.saveCur();
  }
  openParts() {
    const r = this.store.cfg.record, c = this.cur;
    if (!r.on || c.recs.length || c.crashDone) return;
    const free = this.library.usage().free;
    if (free !== null && free < 2e9) { if (!c.fullSaid) { c.fullSaid = true; this.event('note', 'Not recording: less than 2 GB is free on the server'); } return; }
    c.fullSaid = false;
    const n = c.print.parts.length, list = ['overview'].concat(r.nozzle ? ['nozzle'] : []).filter((id) => this.cams[id].configured && this.cams[id].fresh());
    if (!list.length || (list.length < (r.nozzle && this.cams.nozzle.configured ? 2 : 1) && Date.now() - c.t0 < 8000 && !n)) return; // give both cameras a moment
    const fps = r.boost ? Math.max(8, r.fps) : r.fps, part = { start: this.sec(), fps, calm: r.fps, fast: [], cams: list };
    for (const id of list) c.recs.push(new Recorder({ camera: this.cams[id], cam: this.store.cfg.cameras[id], file: path.join(this.library.dirOf(c.print.id), id + '.' + n + '.mp4'), fps, calm: r.fps, crf: r.crf, width: 1280 }));
    c.print.parts.push(part); this.saveCur();
  }
  async closeParts() {
    const c = this.cur; if (!c.recs.length) return;
    this.pace(false); const p = c.print.parts[c.print.parts.length - 1], recs = c.recs; c.recs = [];
    p.length = Math.max(...recs.map((r) => r.written / r.fps));
    await Promise.all(recs.map((r) => r.stop()));
    for (const r of recs) if (r.err) this.log('recording: ' + r.err);
  }
  /** More pictures a second while it matters: the first layer, and whenever a check is worried. */
  pace(want) {
    const c = this.cur, p = c && c.print.parts[c.print.parts.length - 1]; if (!c || !c.recs.length || !p || !p.fast || p.fps === p.calm) return;
    const now = Date.now(); if (want) c.fastUntil = now + 60e3; const on = want === false ? false : c.fastUntil > now, is = c.recs[0].fast;
    if (on === is) { if (on) p.fast[p.fast.length - 1][1] = Math.round((this.sec() - p.start) * 10) / 10; return; }
    for (const r of c.recs) r.fast = on; const t = Math.round((this.sec() - p.start) * 10) / 10; if (on) p.fast.push([t, t]); else if (p.fast.length) p.fast[p.fast.length - 1][1] = t;
  }
  /** What the slicer was set to. OrcaSlicer, PrusaSlicer and SuperSlicer write it at the end of the file. */
  async readSlicer(c) {
    if (/^voroncam\//.test(c.print.file)) return; const t = await this.printer.fileTail(c.print.file, 160e3), o = {}; let n = 0;
    for (const m of t.matchAll(/^; ([a-z][a-z0-9_]{1,60}) = (.*)$/gm)) { if (/host|api|key|passw|user|token|gcode|thumbnail|cafile|notes|post_process|_id$|^different_settings|inherits/.test(m[1]) || m[2].length > 160 || n++ > 900) continue; o[m[1]] = m[2].trim(); }
    if (Object.keys(o).length > 10) this.library.safe(() => fs.writeFileSync(path.join(this.library.dirOf(c.print.id), 'slicer.json'), JSON.stringify(o)));
  }
  layerOf(s) {
    const c = this.cur, info = (s.print_stats.info || {}).current_layer;
    if (info) return info;
    const m = c.meta, z = s.gcode_move && s.gcode_move.gcode_position && s.gcode_move.gcode_position[2], e = s.motion_report && s.motion_report.live_extruder_velocity;
    if (!m.layer_height || z == null || !(e > 0.2)) return c.layer; // only while plastic is going down, so Z hops do not count
    const l = Math.max(1, Math.round((z - (m.first_layer_height || m.layer_height)) / m.layer_height) + 1);
    // a step up counts once it has been seen twice
    if (l > c.layer) { if (c.maybe === l || l === c.layer + 1) { c.maybe = 0; return l; } c.maybe = l; }
    return c.layer;
  }
  async during(s, st) {
    const c = this.cur, ps = s.print_stats, t = this.sec(), cfg = this.store.cfg;
    c.stats = { print_duration: ps.print_duration, total_duration: ps.total_duration, filament_used: ps.filament_used }; c.lastTotal = ps.total_duration;
    for (const x of Object.values(this.cams)) if (x.configured) x.want('print', 15e3);
    this.openParts();
    if (c.recs.length && c.recs.every((r) => r.dead)) await this.closeParts();
    const printing = st === 'printing' && ps.print_duration > 0 && ps.filament_used > 5;
    if (printing) c.layer = this.layerOf(s);
    if (st !== c.was) { if (c.was) this.event(st === 'paused' ? 'pause' : 'resume', st === 'paused' ? 'Paused' : 'Printing again'); c.was = st; 
      if (st === 'paused') for (const a of this.alerts) if (a.pauseAt) { a.pauseAt = 0; this.saveAlert(a); }
      // someone looked and pressed Resume: do not pause again for the same thing right away
      if (st === 'printing') for (const a of this.alerts) if (a.status === 'paused' && a.printId === c.print.id) { a.status = 'resumed'; this.engine.fine(a.check, this.now(), cfg.policy.snoozeMin * 60e3); this.row({ k: 'fine', check: a.check, ms: cfg.policy.snoozeMin * 60e3 }); this.saveAlert(a); }
    }
    if (!c.sampleAt || t - c.sampleAt >= 1.9) {
      c.perf.add(this.scanState(s) ? Object.assign({}, s, { extruder: {} }) : s, t, c.sampleAt ? Math.min(10, t - c.sampleAt) : 0, c.layer); c.sampleAt = t;
      const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10), lp = (s.motion_report && s.motion_report.live_position) || [], h = s.extruder || {}, b = s.heater_bed || {};
      const row = [t, c.layer, r1(lp[2]), r1(lp[0]), r1(lp[1]), r1(h.temperature), h.target, r1(b.temperature), b.target, Math.round(this.progress() * 1000) / 10, Math.round((s.motion_report && s.motion_report.live_velocity) || 0), r1(((s.motion_report && s.motion_report.live_extruder_velocity) || 0) * 2.405), st === 'paused' ? 1 : 0];
      c.tele.push(row);
      if (c.tele.length >= 10) { this.library.append(c.print, 'readings', c.tele); c.tele = []; }
    }
    if (printing && !c.consoleAt) { c.consoleAt = Date.now(); this.readPrep().catch((e) => this.log('console: ' + e.message)); }
    if (!c.savedAt || Date.now() - c.savedAt > 30e3) this.saveCur();
    this.pace((printing && c.layer <= 1) || !!c.scanning || Object.values(this.engine.s).some((x) => x.level > 0 && x !== this.engine.s.camera) || !!(this.boxes && Date.now() - this.boxes.at < 30e3 && this.boxes.p > 0.25));
    if (this.scanState(s) && !c.scanning && !c.print.scan) { c.scanning = true; this.bg('first layer scan', () => this.scan(c).finally(() => { c.scanning = false; })); }
    if (printing && c.layer <= 1 && c.way) this.sendWay(c);
    this.notes(s, printing);
    this.sensorsCheck(s);
    this.runChecks(s, st, printing, t, cfg);
  }
  /** What the printer said while homing, leveling and meshing. Read once the first plastic goes down. */
  async readPrep() {
    const c = this.cur; await this.readConsole(c);
    const s = await this.printer.query({ bed_mesh: 'profile_name,mesh_min,mesh_max,probed_matrix' });
    c.mesh = c.print.mesh = s.bed_mesh || null;
    c.print.perf = c.perf.report(c.meta, c.stats, c.mesh, c.console); this.saveCur();
  }
  async readConsole(c) {
    const from = (c.print.started - 5000) / 1000, last = c.console.length ? c.console[c.console.length - 1].time : 0;
    if (!c.console.length) c.console = this.library.rows(c.print.id, 'console');
    const known = c.console.length ? c.console[c.console.length - 1].time : 0;
    const rows = (await this.printer.console(5000)).filter((l) => l.time >= from && l.time > Math.max(known, last) && !/^(ok )?(B|T\d?):\d/.test(l.message)).map((l) => ({ time: l.time, type: l.type, message: String(l.message).slice(0, 1000) })).slice(-3000);
    if (rows.length) { c.console = c.console.concat(rows); this.library.append(c.print, 'console', rows); }
  }
  progress() { const s = this.s, m = this.cur && this.cur.meta, ps = s.print_stats || {}; const v = (s.virtual_sdcard && s.virtual_sdcard.progress) || 0; return m && m.filament_total && ps.filament_used ? Math.min(1, Math.max(0, ps.filament_used / m.filament_total)) : v; }

  saveCur() { const c = this.cur; c.savedAt = Date.now(); Object.assign(c.print, { layer: c.layer, lastTotal: c.lastTotal, perfState: c.perf.d, seconds: this.sec() }); this.library.save(c.print); }
  event(k, text, extra) {
    if (!this.cur) return null;
    const e = Object.assign({ t: this.sec(), k, text }, extra); this.cur.print.events.push(e); if (this.cur.print.events.length > 500) this.cur.print.events.splice(1, 1); return e;
  }
  /** A message from the printer. A countdown stays one line, and the same text twice is said once. */
  say(text, extra) {
    const c = this.cur, t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 160); if (!c || !t) return;
    const l = c.print.events, shape = (x) => x.replace(/\d+([.,]\d+)?/g, '#'), now = this.sec(), last = l.slice(-3).reverse().find((e) => e.k === 'msg' && /\d/.test(t) && shape(e.text) === shape(t));
    if (l.slice(-6).some((e) => e.k === 'msg' && e.text === t && now - (e.till || e.t) < 20)) return;
    if (last) { last.text = t; last.till = now; return; }
    this.event('msg', t, extra);
  }
  /** What the printer is doing: M117, what macros write in the console, and the steps before the first layer. */
  notes(s, printing) {
    const c = this.cur, m = (s.display_status && s.display_status.message) || '', bed = s.heater_bed || {}, homed = ((s.toolhead || {}).homed_axes || '').length === 3;
    if (m !== this.msg) { const first = this.msg === undefined; this.msg = m; if (!first) this.say(m); }
    if (!printing && !c.first) {
      if (bed.target > 0 && bed.target !== c.bedTo) { c.bedTo = bed.target; c.bedOk = bed.temperature >= bed.target - 1; if (!c.bedOk) this.say('Heating the bed to ' + Math.round(bed.target) + ' °C'); }
      if (c.bedTo && !c.bedOk && bed.temperature >= c.bedTo - 1) { c.bedOk = true; this.say('The bed is at ' + Math.round(c.bedTo) + ' °C'); }
      if (homed && c.homed === false) this.say('Homed'); c.homed = homed;
    }
    if (printing && !c.first) { c.first = true; if (c.layer <= 1 && c.sawPrep) this.event('step', 'Printing the first layer'); }
    if (!printing) c.sawPrep = true;
    if (c.first && c.sawPrep && !c.second && c.layer === 2) { c.second = true; this.event('step', 'First layer done'); }
    if (this.due('notes', printing ? 10e3 : 4e3)) this.bg('messages', () => this.hear(c));
  }
  async hear(c) {
    const l = await this.printer.console(150); if (this.cur !== c || !l.length) return;
    const from = c.heard === undefined ? (c.goesOn ? l[l.length - 1].time : (c.print.started - 2000) / 1000) : c.heard; c.heard = Math.max(from, l[l.length - 1].time);
    for (const x of l) {
      if (!(x.time > from)) continue; const t = String(x.message); let q;
      if ((q = /^(?:\/\/ )?echo:\s*(.+)/.exec(t))) this.say(q[1]);
      else if ((q = /^!!\s*(.+)/.exec(t))) this.say(q[1], { level: 1 });
      else if ((q = /Retries: (\d+)\/\d+ Probed points range: ([\d.]+) tolerance: ([\d.]+)/.exec(t))) this.event('step', 'Leveling the gantry, pass ' + (+q[1] + 1) + ': ' + (+q[2]).toFixed(3) + ' mm off');
      else if (/Mesh Bed Leveling Complete/i.test(t)) this.event('step', 'Bed mesh done');
    }
  }
  async crashed(state, why) {
    const c = this.cur; c.crash = Date.now();
    const msg = String(why || 'Klipper stopped').split('\n')[0].slice(0, 300);
    this.event('crash', 'Klipper stopped: ' + msg);
    c.print.crash = { t: this.sec(), state, message: String(why).slice(0, 2000) }; c.print.keep = true; this.saveCur();
    this.log('Klipper stopped during a print: ' + msg);
    this.raise('crash', 2, msg, 'Klipper stopped during the print');
    try { const tail = await this.printer.logTail(400e3); fs.writeFileSync(path.join(this.library.dirOf(c.print.id), 'klippy-tail.log'), tail, { mode: 0o600 }); } catch (e) { this.log('klippy.log: ' + e.message); }
    try { await this.readConsole(c); } catch (e) { /* klipper is down */ }
  }
  timers() {
    const c = this.cur;
    if (c && c.crash) { for (const x of Object.values(this.cams)) if (x.configured) x.want('print', 15e3); if (Date.now() - c.crash > 60e3) this.finishPrint('klipper stopped', c.print.crash.message.split('\n')[0]).catch((e) => this.log(e.message)); }
    const now = Date.now();
    for (const a of this.alerts) if (a.status === 'open' && a.pauseAt && now >= a.pauseAt) { a.pauseAt = 0; this.pauseFor(a, a.tries ? 'trying again' : 'nobody answered in time', true); }
  }
  async finishPrint(status, message) {
    const c = this.cur; if (!c || c.ending) return; c.ending = true; c.crashDone = true;
    if (c.crash && status !== 'lost') status = 'klipper stopped';
    this.event('end', { completed: 'Print finished', cancelled: 'Print cancelled', error: 'Print stopped with an error', 'klipper stopped': 'Print lost', lost: 'Lost contact with the printer', interrupted: 'Print stopped' }[status] || status);
    if (c.tele.length) { this.library.append(c.print, 'readings', c.tele); c.tele = []; }
    try { await this.readConsole(c); } catch (e) { /* offline */ }
    await this.closeParts();
    c.print.perf = c.perf.report(c.meta, c.stats, c.mesh, c.console);
    c.print.quality = this.quality(c.print.id);
    if (!message && status === 'error') { const l = c.console.filter((x) => /^!!/.test(x.message)).pop(); if (l) message = l.message.replace(/^!!\s*/, ''); }
    Object.assign(c.print, { status, message: String(message || '').slice(0, 500), help: explain(message), ended: Date.now(), seconds: this.sec(), layer: c.layer, duration: Math.round(c.stats.print_duration || 0) });
    for (const a of this.alerts) if (a.status === 'open' && a.check !== 'crash') { a.status = 'over'; a.pauseAt = 0; this.saveAlert(a); }
    try { const f = this.cams.overview.fresh(60e3); if (f) fs.writeFileSync(path.join(this.library.dirOf(c.print.id), 'thumb.jpg'), await image.jpeg(f, this.store.cfg.cameras.overview, 480)); } catch (e) { /* no picture */ }
    this.library.save(c.print);
    if (c.print.scan && !c.print.scan.done) c.print.scan.done = true; this.cur = null; Object.assign(this.state, { bed: 'unknown', bedAt: 0, bedReason: '' }); this.next = {}; this.dotsOf = c.print.id;
    const p = c.print, n = this.store.cfg.notify, test = /^voroncam\//.test(p.file);
    if (n.finished && ['completed', 'error', 'lost'].includes(status)) {
      const mins = Math.round(p.duration / 60);
      this.notify.send({ id: crypto.randomBytes(6).toString('hex'), level: status === 'completed' ? 0 : 2, title: status === 'completed' ? (test ? 'Tuning test printed' : 'Print finished') : test ? 'Tuning test stopped' : 'Print stopped', text: p.file.replace(/\.gcode$/i, '').replace(/^voroncam\//, '') + ' (' + (mins >= 60 ? Math.floor(mins / 60) + ' h ' : '') + (mins % 60) + ' min)' + (message ? '\n' + message : '') + (p.help ? '\n' + p.help : '') + (test && status === 'completed' ? '\nThe result waits under Tuning.' : ''), picture: this.read1(p, 'thumb.jpg'), buttons: [] }).catch(() => {});
    }
    this.wrap(p);
  }
  read1(p, name) { const f = this.library.file(p.id, name); return f ? fs.readFileSync(f) : null; }
  /** After the end: searchable videos and the timelapse, without holding anything up. */
  async wrap(p) {
    if (this.finishing.has(p.id)) return; this.finishing.add(p.id);
    const dir = this.library.dirOf(p.id);
    try {
      const good = [];
      for (let i = 0; i < p.parts.length; i++) {
        const cams = []; for (const id of p.parts[i].cams) if (await finish(path.join(dir, id + '.' + i + '.mp4'))) cams.push(id);
        p.parts[i].cams = cams; if (cams.includes('overview')) good.push(i);
        if (!p.parts[i].length) p.parts[i].length = Math.max(1, (i + 1 < p.parts.length ? p.parts[i + 1].start : p.seconds || 0) - p.parts[i].start);
      }
      this.library.save(p);
      if (good.length) { await timelapse(good.map((i) => path.join(dir, 'overview.' + i + '.mp4')), good.reduce((a, i) => a + p.parts[i].length, 0), this.store.cfg.record.timelapseSec, path.join(dir, 'timelapse.mp4')); p.timelapse = true; }
      const nz = p.parts.map((q, i) => [q, i]).filter(([q]) => q.cams.includes('nozzle'));
      if (nz.length) { await timelapse(nz.map(([, i]) => path.join(dir, 'nozzle.' + i + '.mp4')), nz.reduce((a, [q]) => a + q.length, 0), this.store.cfg.record.timelapseSec, path.join(dir, 'timelapse-nozzle.mp4')); p.timelapseNozzle = true; }
    } catch (e) { this.log('video: ' + e.message); }
    delete p.perfState; p.bytes = this.library.size(p.id); p.ready = true; this.library.save(p); this.finishing.delete(p.id);
  }
  async close(p, status) { Object.assign(p, { status, ended: Date.now() }); if (p.perfState && !p.perf) p.perf = new perf.Collector(p.perfState).report(p.meta, null, p.mesh, this.library.rows(p.id, 'console')); this.library.save(p); await this.wrap(p); }
  /** Prints whose video was not finished before a restart. */
  recover() { for (const p of this.library.list()) if (p.ended && !p.ready) this.wrap(p); }

  /* ---------- checks ---------- */
  due(k, every) { if (this.next[k] && Date.now() < this.next[k]) return false; this.next[k] = Date.now() + every; return true; }
  row(r) { if (this.cur) this.library.append(this.cur.print, 'checks', Object.assign({ t: this.sec() }, r)); }
  /** Runs one check in the background; its answer only counts if the same print is still going. */
  bg(k, fn) {
    this.busy = this.busy || {};
    if (this.busy[k]) return; this.busy[k] = true;
    fn().catch((e) => { if (e.message !== 'skipped' && this.said !== k + e.message) { this.said = k + e.message; this.log(k + ': ' + e.message); } }).finally(() => { this.busy[k] = false; });
  }
  /** Asks the vision AI, and keeps the picture, the answer and how long it took, also when it failed. */
  async ask(kind, pic, ctx, opt) {
    const c = this.cur, t0 = Date.now(), row = { id: crypto.randomBytes(4).toString('hex'), at: t0, t: c ? this.sec() : null, layer: c ? c.layer : null, kind, cam: ['layer1', 'scan', 'nozzle'].includes(kind) ? 'nozzle' : 'overview' };
    try { const v = await this.ai.ask(kind, pic, ctx, opt); const { ms, model, ...said } = v; Object.assign(row, { ms, model, wait: Math.max(0, Date.now() - t0 - ms), v: said }); return v; } catch (e) { Object.assign(row, { ms: e.ms || null, model: e.model || this.store.cfg.ai.visionModel, error: e.message === 'skipped' ? 'Skipped: the AI was still busy with other pictures' : e.message }); throw e; } finally { this.keepLook(c, row, pic).catch((e) => this.log('AI history: ' + e.message)); }
  }
  async keepLook(c, row, pic) {
    const small = await image.jpeg(pic, {}, 480, 6);
    if (c && this.library.has(c.print.id)) {
      const a = (c.print.ai = c.print.ai || {})[row.model] = c.print.ai[row.model] || { n: 0, ms: 0, max: 0, fail: 0, right: 0, wrong: 0 };
      if (row.error) a.fail++; else { a.n++; a.ms += row.ms; a.max = Math.max(a.max, row.ms); }
      if (this.store.cfg.ai.history) { const d = path.join(this.library.dirOf(c.print.id), 'looks'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, row.id + '.jpg'), small); row.pic = row.id + '.jpg'; }
      this.library.append(c.print, 'looks', row); row = Object.assign({ print: c.print.id }, row);
    }
    if (!row.pic) row.inline = small; this.recent.unshift(row); this.recent.length = Math.min(this.recent.length, 60);
  }
  /** Every look of a print. Prints from before 2026.03 have results but no pictures: those come from the video. */
  looks(id) {
    const p = this.library.get(id), rows = this.library.rows(id, 'looks'), first = rows.length ? rows[0].t : Infinity, K = { vision: 'overview', layer1: 'layer1', flow: 'nozzle' };
    const old = this.library.rows(id, 'checks').filter((r) => K[r.k] && r.t < first - 1 && r.ms).map((r) => { const { t, k, ms, model, pic, x, y, mm, ...v } = r; return { id: 't' + Math.round(t * 10), t, kind: K[k], cam: k === 'vision' ? 'overview' : 'nozzle', ms, model: model || '', v, alt: pic || '' }; });
    const m = p.marks || {}; return old.concat(rows).map((r) => (m[r.id] ? Object.assign(r, { mark: m[r.id] }) : r));
  }
  mark(id, look, verdict) {
    const p = this.library.get(id), r = this.looks(id).find((x) => x.id === look); if (!r || !['right', 'wrong', ''].includes(verdict)) throw Object.assign(new Error('That look is not here'), { status: 404 });
    p.marks = p.marks || {}; p.ai = p.ai || {}; const a = p.ai[r.model || 'not recorded'] = p.ai[r.model || 'not recorded'] || { n: 0, ms: 0, max: 0, fail: 0, right: 0, wrong: 0 }, was = p.marks[look]; if (was) a[was]--; if (verdict) { a[verdict]++; p.marks[look] = verdict; } else delete p.marks[look]; this.library.save(p);
  }
  /** One picture out of a recording. */
  async still(id, cam, t, w = 960) {
    const p = this.library.get(id), i = p.parts.findIndex((q) => t >= q.start - 1 && t <= q.start + (q.length || 1e9) + 1 && q.cams.includes(cam)), f = i >= 0 && this.library.file(id, cam + '.' + i + '.mp4'); if (!f) return null;
    return image.ff(['-ss', String(Math.max(0, Math.min((p.parts[i].length || 1e9) - 0.6, t - p.parts[i].start))), '-i', f, '-frames:v', '1', '-vf', "scale='min(" + w + ",iw)':-2", '-q:v', '4', '-f', 'mjpeg', 'pipe:1']).catch(() => null);
  }
  ctx() { const c = this.cur, z = this.s.gcode_move && this.s.gcode_move.gcode_position; return { layer: c.layer, layers: c.meta.layer_count, z: z ? Math.round(z[2] * 10) / 10 : '?' }; }
  runChecks(s, st, printing, t, cfg) {
    const c = this.cur, k = cfg.checks, ov = this.cams.overview, nz = this.cams.nozzle;
    if (st !== 'paused' && this.due('health', 10e3)) this.bg('health', () => this.health());
    if (!printing) { c.e0 = null; return; }
    const same = () => this.cur === c && !c.ending && c.was === 'printing'; this.watching(c, k, ov);
    if (k.failure.on && ov.fresh() && this.due('fast', cfg.ai.fastEvery * 1000)) this.bg('detector', async () => {
      const f = ov.fresh(), pic = await image.jpeg(f, cfg.cameras.overview, 1280), d = await this.ai.detect(pic);
      c.detAt = Date.now(); if (!same()) return;
      const e = this.engine.fast(this.now(), d.p); this.boxes = { at: Date.now(), list: d.detections, p: d.p };
      this.row({ k: 'fast', p: d.p, boxes: d.detections.slice(0, 8).map((x) => x.box) });
      await this.judge('failure', e, pic, d.detections);
      // a hint of trouble is worth a second opinion right away
      if (this.ai.hasVision && d.p > 0.25 && this.due('vision-soon', 25e3)) this.next.vision = 0;
    });
    if (k.failure.on && this.ai.hasVision && ov.fresh() && c.layer >= 2 && this.due('vision', cfg.ai.visionEvery * 1000)) this.bg('vision', async () => {
      const pic = await image.jpeg(ov.fresh(), cfg.cameras.overview, 896), v = await this.ask('overview', pic, this.ctx(), { urgent: this.engine.s.failure.level ? 3 : 0 }); c.visAt = Date.now();
      if (!same()) return;
      this.row(Object.assign({ k: 'vision' }, v)); this.lastVision = Object.assign({ at: Date.now() }, v);
      await this.judge('failure', this.engine.vision(this.now(), v), pic, this.boxes && Date.now() - this.boxes.at < 60e3 ? this.boxes.list : []);
    });
    const flow = (s.motion_report && s.motion_report.live_extruder_velocity) || 0;
    if (nz.configured && nz.fresh() && this.ai.hasVision && flow > 0.3) {
      if (k.firstLayer.on && c.layer <= 1 && this.due('layer1', 7e3)) this.bg('first layer', async () => {
        const f = nz.fresh(), q = await this.printer.query({ motion_report: 'live_position' }), pos = q.motion_report.live_position;
        const pic = await image.jpeg(f, cfg.cameras.nozzle, 768), v = await this.ask('layer1', pic, null, { urgent: 1 });
        if (!same()) return;
        const row = Object.assign({ k: 'layer1', x: Math.round(pos[0]), y: Math.round(pos[1]) }, v);
        if (v.adhesion !== 'unclear') this.dots.push({ x: row.x, y: row.y, a: v.adhesion, t: this.sec() });
        if (!['good', 'unclear'].includes(v.adhesion)) row.pic = this.savePic(pic, 'layer1');
        this.row(row);
        await this.judge('firstLayer', this.engine.firstLayer(this.now(), v), pic);
        this.row({ k: 'blob', yes: v.blob }); await this.judge('nozzle', this.engine.nozzleBlob(this.now(), v.blob), pic);
      });
      else if ((k.runout.on || k.nozzle.on) && c.layer > 1 && this.due('flow', this.engine.s.runout.miss ? 12e3 : 30e3)) this.bg('nozzle', async () => {
        const e0 = c.e0, e1 = this.s.print_stats.filament_used;
        const pic = await image.jpeg(nz.fresh(), cfg.cameras.nozzle, 768), v = await this.ask('nozzle', pic, null, { urgent: this.engine.s.runout.miss ? 2 : 0 });
        if (!same()) return;
        c.e0 = e1; const mm = e0 === null ? 0 : e1 - e0;
        this.row(Object.assign({ k: 'flow', mm: Math.round(mm) }, v));
        await this.judge('runout', this.engine.flow(this.now(), v.flow, mm), pic);
        this.row({ k: 'blob', yes: v.blob }); await this.judge('nozzle', this.engine.nozzleBlob(this.now(), v.blob), pic);
      });
    }
    // a sharp close-up now and then: the best of the pictures from the next slow moment
    if (cfg.quality.on && !c.scanning && nz.configured && nz.fresh() && c.layer >= 1 && !/^voroncam\//.test(c.print.file)) {
      const v = s.motion_report ? s.motion_report.live_velocity : 99, waited = c.snapAt ? (Date.now() - c.snapAt) / 1000 : 1e9;
      if (waited > cfg.quality.every && (v < 40 || waited > cfg.quality.every * 2)) { c.snapAt = Date.now(); this.bg('close-up', () => this.closeUp(c)); }
    }
    if (k.nozzle.on && nz.fresh() && this.due('view', 10e3)) this.bg('nozzle view', async () => {
      const f = nz.fresh(), g = await image.gray(f, cfg.cameras.nozzle);
      if (!this.ref) {
        if (fs.existsSync(this.refFile)) this.ref = await image.gray(fs.readFileSync(this.refFile), {});
        else if (c.layer >= 2 && image.measure(g).sharp > 40) { await this.setRef(f); return; } else return;
      }
      if (!same()) return;
      const like = Math.round(image.alike(this.ref, g, cfg.cameras.nozzleRoi) * 1000) / 1000;
      this.row({ k: 'view', like });
      await this.judge('nozzle', this.engine.nozzleView(this.now(), like), await image.jpeg(f, cfg.cameras.nozzle, 768));
    });
  }
  /** Is anybody still looking? When the detector or the vision AI goes silent during a print, you must know. */
  watching(c, k, ov) {
    const now = Date.now(); if (this.library.trouble && !c.diskSaid) { c.diskSaid = true; this.raise('disk', 1, this.library.trouble.error + '. The checks go on, but nothing of this print is saved. Free some space on the server.', 'Recording is not possible').catch((e) => this.log(e.message)); }
    if (!k.failure.on || !ov.fresh()) { c.detAt = c.visAt = now; return; } c.detAt = c.detAt || now; c.visAt = c.visAt || now;
    const det = now - c.detAt < 180e3, vis = this.ai.hasVision && (now - c.visAt < Math.max(600e3, this.store.cfg.ai.visionEvery * 3000) || c.layer < 2); if (c.layer < 2) c.visAt = now;
    if (!det && !c.detSaid) { c.detSaid = true; this.raise('ai', vis ? 1 : 2, vis ? 'Only the vision AI is looking for failures now, every few minutes. Check that the container voroncam-detector is running.' : 'Nothing is looking for failures now. Check the container voroncam-detector' + (this.ai.hasVision ? ' and the AI server.' : '.'), 'The failure detector does not answer').catch((e) => this.log(e.message)); }
    if (det && c.detSaid) { c.detSaid = false; this.closeAlerts('ai', 'it answers again'); this.event('passed', 'The failure detector answers again'); }
    if (this.ai.hasVision && !vis && !c.visSaid) { c.visSaid = true; this.event('note', 'The vision AI has not answered for a while. The detector goes on alone'); }
    if (vis && c.visSaid) { c.visSaid = false; this.event('note', 'The vision AI answers again'); }
  }
  /* ---------- the scan of the finished first layer ---------- */
  /** 0 no scan, 1 cooling or heating, 2 looking. The macro on the printer says so. */
  scanState(s) { const m = s[SCAN]; return m ? Number(m.scanning) || 0 : 0; }
  /** Tells the macro what is chosen in Settings. Only between prints, and only when something differs. */
  scanSync() {
    const m = this.s[SCAN]; if (!m) return;
    const w = this.store.cfg.scan, want = { enabled: w.on && this.store.cfg.policy.armed && this.cams.nozzle.configured ? 1 : 0, speed: w.speed, step: w.step };
    const l = Object.entries(want).filter(([k, v]) => Number(m[k]) !== v).map(([k, v]) => 'SET_GCODE_VARIABLE MACRO=_VORONCAM_SCAN VARIABLE=' + k + ' VALUE=' + v);
    if (l.length && this.due('scan-sync', 10e3)) this.bg('scan settings', () => this.printer.gcode(l.join('\n')));
  }
  /**
   * Reads the print file once, for two things: where layer 1 has plastic (the scan passes only there; without
   * it the macro follows the outlines of the parts), and whether every move stays on the printer.
   */
  async readFile(c) {
    const m = this.s[SCAN], f = c.print.file, w = this.store.cfg.scan, b = this.store.cfg.printer, th = this.s.toolhead || {}; if (!c.meta.size || /^voroncam\//.test(f)) return;
    let r = m && m.path_for !== undefined && Number(m.enabled) && c.layer <= 1 ? new Way.Reader(b.bedX, b.bedY) : null, far = null;
    if (!c.print.range && Array.isArray(th.axis_minimum) && Array.isArray(th.axis_maximum)) { const F = this.facts || await this.readFacts().catch(() => null), now = String((this.s.skew_correction || {}).current_profile_name || '').toLowerCase(); far = new Reach({ min: th.axis_minimum, max: th.axis_maximum }, F ? F.skews[now] || F.skews[F.loads] : null); }
    if (!r && !far) return;
    const plan = () => { const l = Way.plan(r, w, [0, b.bedY]); r = null; if (!l || this.cur !== c) return; const z = Way.size(l, w.speed); this.log('first layer scan: ' + l.length + ' passes, ' + (z.mm / 1000).toFixed(1) + ' m of plastic, about ' + Math.ceil(z.s / 60) + ' min'); c.way = { id: c.meta.size, path: l.map((p) => p.map((v) => Math.round(v))) }; };
    await this.printer.fileRead(f, (t) => { if (far) far.push(t); if (r && r.push(t)) plan(); return this.cur !== c || (!far && !r); }, 400e6); if (r) plan(); if (!far || this.cur !== c || c.ending) return;
    const v = far.verdict(); c.print.range = v ? { ok: false, text: v.text } : { ok: true }; if (v) await this.raise('range', 2, v.text, 'This print does not fit on the printer');
  }
  /** Sent while layer 1 is being printed: before that the start macro keeps the printer busy. */
  sendWay(c) {
    const m = this.s[SCAN]; if (!m || Number(m.path_for) === c.way.id || this.scanState(this.s) || !this.due('scan-way', 30e3)) return;
    const set = (k, v) => 'SET_GCODE_VARIABLE MACRO=_VORONCAM_SCAN VARIABLE=' + k + ' VALUE="' + v + '"'; this.bg('scan path', () => this.printer.gcode(set('path', JSON.stringify(c.way.path)) + '\n' + set('path_for', c.way.id)));
  }
  /**
   * While the macro moves the camera over the parts, every place is measured in the live picture. What has no
   * twin elsewhere on the layer goes to the vision AI at once, and so do a few ordinary places, in case the
   * whole layer is bad. Photos are kept only of problems. The rest is in the recording.
   */
  async scan(c) {
    const cam = this.cams.nozzle, cfg = this.store.cfg, on = () => this.cur === c && !c.ending; if (!cam.configured) return;
    const parts = this.parts().filter((p) => !p.skipped && p.polygon.length > 2).map((p) => p.polygon.map((q) => [Math.round(q[0]), Math.round(q[1])]));
    const boxes = parts.map((p) => [Math.min(...p.map((q) => q[0])) - 4, Math.min(...p.map((q) => q[1])) - 6, Math.max(...p.map((q) => q[0])) + 4, Math.max(...p.map((q) => q[1])) + 6]);
    const over = (p) => !boxes.length || boxes.some((b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3]);
    const r = c.print.scan = { live: true, from: this.sec(), to: null, shots: 0, looked: 0, issues: 0, unsure: 0, parts, done: false }, layer = new Scan.Layer(), shots = [], t0 = Date.now(), J = this.spots(c, r, on); let last = null, lost = 0, spread = 0, slow = 0;
    this.event('scan', 'Looking over the first layer');
    while (on() && Date.now() - t0 < 3600e3) {
      cam.want('scan', 15e3); let q;
      try { q = await this.printer.query({ [SCAN]: 'scanning,speed', motion_report: 'live_position,live_velocity' }); lost = 0; } catch (e) { if (++lost > 20) break; await nap(500); continue; }
      const st = this.scanState(q); if (!st) break; const p = q.motion_report.live_position, v = q.motion_report.live_velocity, jpeg = cam.fresh(1000);
      if (st !== 2 || v > Number(q[SCAN].speed) * 1.5) slow = 0; else if (!slow) slow = Date.now(); // a picture from a jump is blurred, and of another place
      if (st !== 2 || !jpeg || cam.at < slow + 60 || v < 1 || v > Number(q[SCAN].speed) * 1.5 || !slow || (last && Math.hypot(p[0] - last[0], p[1] - last[1]) < 5) || !over(p)) { await nap(40); continue; }
      last = p;
      try {
        const s = layer.add({ x: Math.round(p[0]), y: Math.round(p[1]) }, await Scan.read(jpeg, cfg.cameras.nozzle)); Object.assign(s, { t: this.sec(), jpeg, odd: 0 }); shots.push(s); r.shots = shots.length;
        this.library.append(c.print, 'scan', { t: s.t, x: s.x, y: s.y }); this.weigh(layer, shots, s);
        const held = shots.filter((x) => x.jpeg); if (held.length > 90) held.reduce((a, b) => (b.odd < a.odd ? b : a)).jpeg = null; // only the likely ones stay in memory
        if (Date.now() - spread > 30e3 && J.asked.length < 40) { spread = Date.now(); J.ask(s, jpeg, true); }
        else if (shots.length > 60 && s.odd >= Scan.ODD + 1 && J.free(s)) J.ask(s, jpeg);
      } catch (e) { if (this.said !== e.message) { this.said = e.message; this.log('first layer scan: ' + e.message); } }
    }
    r.to = this.sec(); if (!on()) return;
    // now the whole layer is known: weigh everything once more
    for (const s of shots) { const l = layer.lonely(s); s.v = l ? l.v : null; await nap(0); }
    const vs = shots.map((s) => s.v).filter((v) => v != null); for (const s of shots) s.odd = s.v == null ? 0 : Scan.above(s.v, vs);
    for (const s of Scan.pick(shots.filter((x) => x.jpeg), 24)) if (J.free(s)) J.ask(s, s.jpeg);
    shots.length = 0; await J.idle(); if (!on()) return; this.scanDone(c, r, J);
  }
  weigh(layer, shots, s) { const l = layer.lonely(s); s.v = l ? l.v : null; s.odd = l ? Scan.above(l.v, shots.map((x) => x.v).filter((v) => v != null)) : 0; }
  /** The line of places the vision AI looks at. Nothing here can pause a print: it only reports. */
  spots(c, r, on) {
    const J = { asked: [], fails: 0, chain: Promise.resolve(), alert: null }, use = this.ai.hasVision && this.store.cfg.checks.firstLayer.on;
    J.free = (s) => J.asked.filter((o) => !o.plain).length < 24 && !J.asked.some((o) => Math.hypot(o.x - s.x, o.y - s.y) < 12); J.idle = () => J.chain;
    J.ask = (s, jpeg, plain) => { const o = { t: s.t, x: s.x, y: s.y, odd: s.odd, plain: !!plain }; J.asked.push(o); J.chain = J.chain.then(() => look(o, jpeg)).catch((e) => this.log('first layer scan: ' + e.message)); };
    const look = async (o, jpeg) => {
      if (!on()) return; let v = null; const small = await image.jpeg(jpeg, this.store.cfg.cameras.nozzle, 768);
      if (use && J.fails < 3) try { v = await this.ask('scan', small, null, { urgent: 1, maxAge: 600e3 }); J.fails = 0; } catch (e) { J.fails++; } if (!on()) return;
      const bad = !!v && BAD.includes(v.adhesion); if (v) { r.looked++; if (v.adhesion !== 'unclear') this.dots.push({ x: o.x, y: o.y, a: v.adhesion, t: o.t }); } if (!v && o.plain) return;
      const row = { t: o.t, x: o.x, y: o.y, odd: o.odd, plain: o.plain }; if (v) row.v = { adhesion: v.adhesion, confidence: v.confidence, reason: v.reason };
      if (bad || !v) { row.pic = String(Math.round(o.t * 10)).padStart(6, '0') + '.jpg'; const d = path.join(this.library.dirOf(c.print.id), 'scan'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, row.pic), await image.jpeg(jpeg, this.store.cfg.cameras.nozzle, 1280, 4)); if (bad) r.issues++; else r.unsure++; }
      this.library.append(c.print, 'spots', row);
      if (bad && v.confidence >= 0.5 && !J.alert && !this.engine.snoozed('firstLayer', this.now())) J.alert = await this.raise('firstLayer', 1, v.reason, 'The scan found a problem on the first layer', small, null, 0.5, null, true);
    };
    return J;
  }
  scanDone(c, r, J) {
    r.done = true; const n = (k, w) => k + ' ' + w + (k === 1 ? '' : 's');
    this.event('scan', 'First layer scan: ' + (r.issues ? n(r.issues, 'place') + ' with a problem' : r.looked ? 'no problem found' : r.unsure ? '' : 'nothing stands out') + (r.unsure ? (r.issues || r.looked ? ', ' : '') + n(r.unsure, 'odd place') + ' the AI did not judge' : ''));
    if (J.alert && r.issues > 1 && J.alert.status === 'open') { J.alert.text = r.issues + ' places look wrong. The first: ' + J.alert.text; this.saveAlert(J.alert); } this.saveCur();
  }
  /** The same search on a scan from before 2026.05, which was a pile of photos. */
  async rescan(id) {
    const p = this.library.get(id), rows = this.library.rows(id, 'scan').filter((x) => x.pic), r = p.scan, layer = new Scan.Layer(), shots = []; Object.assign(r, { again: { running: true, done: 0, total: rows.length }, looked: 0, issues: 0, unsure: 0 });
    try {
      for (const x of rows) { const f = this.library.file(id, 'scan/' + x.pic); if (!f) continue; shots.push(Object.assign(layer.add(x, await Scan.read(fs.readFileSync(f))), { t: x.t, pic: x.pic })); r.again.done++; if (this.cur) throw new Error('Stopped, because a print started'); }
      for (const s of shots) { const l = layer.lonely(s); s.v = l ? l.v : null; await nap(0); } const vs = shots.map((s) => s.v).filter((v) => v != null); for (const s of shots) s.odd = s.v == null ? 0 : Scan.above(s.v, vs);
      const list = Scan.pick(shots, 24), out = []; Object.assign(r.again, { done: 0, total: list.length, stage: 'ai' }); let fails = 0;
      for (const s of list) {
        let v = null; if (this.ai.hasVision && fails < 3) try { v = await this.ask('scan', await image.jpeg(fs.readFileSync(this.library.file(id, 'scan/' + s.pic)), {}, 768), null, { urgent: 1, maxAge: 600e3 }); fails = 0; } catch (e) { fails++; } if (this.cur) throw new Error('Stopped, because a print started');
        const row = { t: s.t, x: s.x, y: s.y, odd: s.odd, pic: s.pic }; if (v) { r.looked++; row.v = { adhesion: v.adhesion, confidence: v.confidence, reason: v.reason }; if (BAD.includes(v.adhesion)) r.issues++; } else r.unsure++; out.push(row); r.again.done++;
      }
      fs.rmSync(path.join(this.library.dirOf(id), 'spots.jsonl'), { force: true }); this.library.append(p, 'spots', out); r.again = { running: false, ok: true };
    } catch (e) { r.again = { running: false, error: e.message }; } this.library.save(p);
  }
  /** Keeps only the photos of a problem, or that nobody judged. */
  trimScan(id) { const keep = new Set(this.library.rows(id, 'spots').filter((s) => s.pic && (!s.v || BAD.includes(s.v.adhesion))).map((s) => s.pic)), d = path.join(this.library.dirOf(id), 'scan'), p = this.library.get(id); let n = 0; for (const f of fs.readdirSync(d)) if (!keep.has(f)) { fs.rmSync(path.join(d, f)); n++; } p.scan.trimmed = true; p.bytes = this.library.size(id); this.library.save(p); return n; }
  now() { return Date.now(); }
  async closeUp(c) {
    const cam = this.cams.nozzle; let top = null;
    for (let i = 0; i < 10; i++) { const f = await cam.next(2000), q = await this.printer.query({ motion_report: 'live_position,live_velocity' }), g = await M.load(f, this.store.cfg.cameras.nozzle), e = M.sharp(g, [0.5, 0.65], 200); if (!top || e > top.e) top = { e, f, g, p: q.motion_report.live_position }; }
    if (this.cur !== c || c.ending) return; const name = String(Math.round(this.sec())).padStart(6, '0') + '.jpg', d = path.join(this.library.dirOf(c.print.id), 'snaps'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, name), await image.jpeg(top.f, this.store.cfg.cameras.nozzle, 1280, 4));
    this.library.append(c.print, 'snaps', { t: this.sec(), layer: c.layer, x: Math.round(top.p[0]), y: Math.round(top.p[1]), z: Math.round(top.p[2] * 100) / 100, sharp: Math.round(top.e), even: top.e < 90 ? null : M.even(top.g), pic: name });
  }
  /** The middle of all close-ups that were sharp enough to measure. */
  quality(id) { const v = this.library.rows(id, 'snaps').map((r) => r.even).filter((x) => x != null); return v.length < 5 ? null : { even: Math.round(M.median(v)), from: v.length }; }
  async setRef(frame) {
    const f = frame || await this.cams.nozzle.next();
    const up = await image.jpeg(f, this.store.cfg.cameras.nozzle, 1280, 2);
    fs.writeFileSync(this.refFile, up); this.ref = await image.gray(up, {}); this.engine.fine('nozzle', Date.now(), 0);
  }
  /** Dark, blurred, frozen or missing pictures: then nobody is really watching. */
  async health() {
    if (!this.store.cfg.checks.camera.on) return;
    for (const [id, cam] of Object.entries(this.cams)) {
      if (!cam.configured) continue;
      if (this.cur && Date.now() - (this.cur.healthFrom = this.cur.healthFrom || Date.now()) < 20e3) continue; // cameras need a moment to start
      const who = id === 'overview' ? 'The main camera' : 'The nozzle camera'; let bad = '', m = null;
      const f = cam.fresh(8000);
      if (!f) bad = who + ' is not sending pictures' + (cam.error ? ' (' + cam.error + ')' : '');
      else {
        const g = await image.gray(f, this.store.cfg.cameras[id]); m = image.measure(g);
        const moving = this.s.motion_report && this.s.motion_report.live_velocity > 5, old = this.gray[id];
        // away from the bed the nozzle camera sees a lit nozzle in front of black, which is fine
        if (id === 'nozzle' ? m.contrast < 12 : m.mean < 14 || m.contrast < 4) bad = who + ' picture is too dark to see anything';
        else if (m.sharp < 25) bad = who + ' picture is blurry';
        else if (old && moving && this.gray[id + 'n'] !== cam.count && image.diff(old, g) < 0.02) bad = who + ' picture is frozen';
        this.gray[id] = g; this.gray[id + 'n'] = cam.count;
      }
      this.seen = this.seen || {}; this.seen[id] = { at: Date.now(), bad, m };
      if (this.cur) await this.judge('camera', this.engine.camera(this.now(), id, bad), f ? await image.jpeg(f, this.store.cfg.cameras[id], 768) : null);
    }
  }
  sensorsCheck(s) {
    let any = false, empty = false;
    for (const [k, v] of Object.entries(s)) if (/^filament_(switch|motion)_sensor /.test(k) && v && v.enabled !== false) { any = true; if (v.filament_detected === false) empty = true; }
    this.state.filamentSensor = any ? (empty ? 'empty' : 'ok') : 'none';
    if (!any || !this.store.cfg.checks.runout.on || (this.cur.sensorWas || false) === empty) return;
    this.cur.sensorWas = empty; this.row({ k: 'sensor', empty });
    const e = this.engine.sensor(this.now(), empty); this.judge('runout', e, null).catch(() => {});
  }
  async lookAtBed() {
    const pic = await image.jpeg(await this.cams.overview.next(), this.store.cfg.cameras.overview, 896);
    const v = await this.ask('bed', pic, null, { urgent: 1 });
    Object.assign(this.state, { bed: v.bed, bedAt: Date.now(), bedReason: v.reason }); return v;
  }
  /** One look as a print starts, while the bed heats and nothing has been printed yet. */
  async bedAtStart(c) {
    const cfg = this.store.cfg, early = () => this.cur === c && !c.ending && !((this.s.print_stats || {}).print_duration > 0); if (!cfg.checks.bed.on || !this.ai.hasVision || !this.cams.overview.configured) return;
    for (let i = 0; i < 3 && early(); i++) {
      if (i) await nap(5000); let v; try { v = await this.lookAtBed(); } catch (e) { if (i === 2) { if (this.cur === c && !c.ending) this.event('note', 'The bed was not checked: ' + e.message); throw e; } continue; }
      if (!early()) return; if (v.bed === 'unclear') continue;
      if (v.bed === 'object') { const f = this.cams.overview.fresh(60e3); await this.raise('bed', 1, (v.reason || 'The camera sees an object').replace(/[.\s]+$/, '') + '. If it should not be there, stop the print before the toolhead reaches it.', null, f ? await image.jpeg(f, cfg.cameras.overview, 768) : null); }
      return;
    }
  }
  idle() { this.scanSync(); }

  /* ---------- alerts and actions ---------- */
  savePic(buf, kind) { let ok = false; const n = kind.toLowerCase() + '-' + Math.round(this.sec()) + '-' + crypto.randomBytes(2).toString('hex') + '.jpg'; this.library.safe(() => { fs.writeFileSync(path.join(this.library.dirOf(this.cur.print.id), 'pics', n), buf); ok = true; }); return ok ? n : undefined; }
  async judge(check, e, pic, boxes) {
    const c = this.cur; if (!c || c.ending) return;
    const open = this.alerts.find((a) => a.check === check && a.status === 'open' && a.printId === c.print.id);
    if (open) { open.risk = e.risk; open.peak = Math.max(open.peak, e.risk); }
    if (open && !e.level) { open.status = 'passed'; open.pauseAt = 0; this.saveAlert(open); this.event('passed', check === 'camera' ? (open.cam === 'nozzle' ? 'The nozzle camera is fine again' : 'The main camera is fine again') : 'Looks normal again: ' + open.title, { cam: open.cam }); return; }
    if (!e.level || this.engine.snoozed(check, this.now()) || (open && open.level >= e.level)) return;
    await this.raise(check, e.level, e.detail, null, pic, boxes, e.risk, open);
  }
  policy(check, level) {
    const p = this.store.cfg.policy, own = this.store.cfg.checks[check];
    const want = level === 2 ? p.act : p.warn;
    if (want === 'off') return 'off';
    if (!own || own.alertOnly || !p.armed) return 'alert';
    return want;
  }
  async raise(check, level, detail, title, pic, boxes, risk, open, only) {
    const c = this.cur; let does = this.policy(check, level); if (does === 'off') return null; if (only) does = 'alert';
    const a = open || { id: crypto.randomBytes(6).toString('hex'), check, printId: c && c.print.id, at: Date.now(), t: c ? this.sec() : 0, status: 'open', peak: 0, verdict: '' };
    a.cam = check === 'camera' ? this.engine.s.camera.which : check === 'runout' && this.engine.s.runout.sensor ? undefined : CAM[check];
    if (check === 'camera') { title = detail; detail = /not sending|frozen/.test(title) ? 'Check its cable and the camera service on the printer. Until it is back, nothing is checked through it.' : /dark/.test(title) ? 'Check the light. The checks that use this camera cannot see.' : 'Check the lens and its focus. The checks that use this camera cannot see well.'; }
    Object.assign(a, { level, risk: risk || (level === 2 ? 1 : 0.5), title: title || TITLES[check][level - 1], text: detail || '', pauseAt: 0, does }); a.peak = Math.max(a.peak, a.risk);
    if (c && pic) { try { a.pic = this.savePic(pic, check); } catch (e) { this.log(e.message); } }
    if (check === 'failure' && boxes && boxes.length) { a.boxes = boxes.slice(0, 6).map((b) => b.box); const p = this.partAt(boxes[0].box); if (p) a.part = p; }
    if (!open) { this.alerts.unshift(a); this.alerts.length = Math.min(this.alerts.length, 100); if (c) c.print.alerts.unshift(a); }
    this.event('alert', a.title, { alert: a.id, level, cam: a.cam, detail: check === 'camera' ? '' : a.text });
    this.log((level === 2 ? 'ACT' : 'WARN') + ' ' + check + ': ' + (a.text || a.title) + ' (risk ' + Math.round(a.risk * 100) + '%)');
    if (does === 'pause_after') a.pauseAt = Date.now() + this.store.cfg.policy.graceMin * 60e3;
    this.saveAlert(a);
    if (does === 'pause') await this.pauseFor(a, 'as you set it', true);
    if (this.store.cfg.notify.level === 'warn' || level === 2) this.tell(a, pic);
    return a;
  }
  tell(a, pic) {
    const c = this.cur, g = this.store.cfg.policy.graceMin;
    const lines = [a.text || '', a.status === 'paused' ? 'The print is paused.' : a.pauseAt ? 'It will be paused in ' + g + ' min unless you say it is fine.' : '', c ? c.print.file.replace(/\.gcode$/i, '') + (c.layer ? ', layer ' + c.layer : '') : ''].filter(Boolean);
    const b = ['crash', 'camera', 'ai', 'disk'].includes(a.check) ? [] : a.status === 'paused' ? [] : ['pause', 'fine'].concat(a.part ? ['skip'] : []);
    this.notify.send({ id: a.id, level: a.level, title: a.title, text: lines.join('\n'), picture: pic, printId: a.printId, pic: a.pic, buttons: b }).catch((e) => this.log(e.message));
  }
  saveAlert(a) { const p = a.printId && this.library.get(a.printId); if (p) { const i = p.alerts.findIndex((x) => x.id === a.id); if (i >= 0) p.alerts[i] = a; this.library.save(p); } }
  closeAlerts(check, how) { for (const a of this.alerts) if (a.check === check && a.status === 'open') { a.status = 'passed'; a.how = how; this.saveAlert(a); } }
  /** auto: nobody is standing by, so a pause that fails is tried again. */
  async pauseFor(a, why, auto) {
    try {
      const q = await this.printer.query({ print_stats: 'state,filename' });
      if (q.print_stats.state !== 'printing' || (this.cur && q.print_stats.filename !== this.cur.print.file)) { a.pauseAt = 0; this.saveAlert(a); return; }
      const m = a.check === 'runout' ? this.store.cfg.printer.runoutMacro : 'PAUSE';
      a.status = 'pausing'; this.saveAlert(a); this.event('action', 'Pausing the print (' + why + ')', { alert: a.id });
      if (m === 'PAUSE') await this.printer.pause(); else await this.printer.gcode(m);
      const after = (await this.printer.query({ print_stats: 'state' })).print_stats.state;
      if (after === 'printing') throw new Error('the printer is still printing after the pause command');
      a.status = 'paused'; a.error = ''; this.saveAlert(a); if (a.tries) this.tell(a, null);
    } catch (e) {
      a.status = 'open'; a.error = 'Could not pause: ' + e.message; const first = !a.tries, again = auto && (a.tries || 0) < 4; if (again) { a.tries = (a.tries || 0) + 1; a.pauseAt = Date.now() + 15e3; } this.saveAlert(a); this.log(a.error); this.event('action', a.error, { alert: a.id });
      if (first || !again) this.notify.send({ id: a.id, level: 2, title: 'Could not pause the print', text: e.message + '\n' + (again ? 'VoronCAM keeps trying. ' : '') + 'Check the printer now.', printId: a.printId, pic: a.pic, buttons: ['pause'] }).catch(() => {});
    }
  }
  /** An answer to an alert: from the page, or a button on the phone. */
  async answer(id, what, who) {
    const a = this.alerts.find((x) => x.id === id);
    if (!a || !['open', 'pausing'].includes(a.status)) throw new Error('That alert is already closed');
    if (what === 'pause') { a.pauseAt = 0; a.verdict = a.verdict || 'right'; await this.pauseFor(a, 'from the ' + who); if (a.error && a.status === 'open') throw new Error(a.error); } else if (what === 'fine') {
      a.status = 'fine'; a.pauseAt = 0; a.verdict = 'wrong'; const ms = this.store.cfg.policy.snoozeMin * 60e3;
      if (this.engine.s[a.check]) { this.engine.fine(a.check, this.now(), ms); this.row({ k: 'fine', check: a.check, ms }); }
      this.event('answer', "You said it's fine (" + who + ')', { alert: a.id });
    } else if (what === 'skip') {
      if (!a.part) throw new Error('It is not clear which part this is about');
      await this.skipPart(a.part, who); a.status = 'skipped'; a.pauseAt = 0; a.verdict = 'right'; this.engine.fine('failure', this.now(), this.store.cfg.policy.snoozeMin * 60e3);
    } else if (what === 'close') { a.status = 'closed'; a.pauseAt = 0; } else throw new Error('Unknown answer');
    this.saveAlert(a); return a;
  }
  parts() {
    const e = this.s.exclude_object; if (!e || !e.objects) return [];
    return e.objects.map((o) => ({ name: o.name, center: o.center || null, polygon: (o.polygon || []).slice(0, 200), skipped: (e.excluded_objects || []).includes(o.name), now: e.current_object === o.name }));
  }
  async skipPart(name, who) {
    const p = this.parts().find((x) => x.name === name);
    if (!this.cur || !p) throw new Error('That part is not in this print');
    if (p.skipped) throw new Error('That part is already skipped');
    if (this.parts().filter((x) => !x.skipped).length < 2) throw new Error('It is the only part left. Cancel the print instead.');
    if (!/^[A-Za-z0-9_.+-]{1,200}$/.test(name)) throw new Error('This part name cannot be sent to Klipper');
    await this.printer.gcode('EXCLUDE_OBJECT NAME=' + name); this.event('action', 'Skipping ' + name + ' (' + who + ')');
  }
  /** Which part a spot in the main picture belongs to. Needs the four bed corners from Settings. */
  partAt(box) {
    const q = this.store.cfg.cameras.corners, ps = this.parts().filter((p) => !p.skipped && p.center); if (!q || ps.length < 2) return null;
    const b = toBed(q, this.store.cfg.printer, box[0], Math.min(1, box[1] + box[3] / 2)); if (!b) return null;
    const d = ps.map((p) => [Math.hypot(p.center[0] - b[0], p.center[1] - b[1]), p.name]).sort((x, y) => x[0] - y[0]);
    return d[0][0] < 80 && d[1][0] - d[0][0] > 12 ? d[0][1] : null; // only when it is clearly one of them
  }

  /* ---------- for the page ---------- */
  view() {
    const s = this.s, c = this.cur, now = Date.now(), temp = {};
    for (const [k, v] of Object.entries(s)) if (v && typeof v.temperature === 'number' && TEMPS.test(k) && !(k.startsWith('temperature_host ') && s['temperature_sensor ' + k.slice(17)])) temp[k] = { now: Math.round(v.temperature * 10) / 10, target: v.target };
    const checks = {}; for (const [k, e] of Object.entries(this.engine.s)) checks[k] = { risk: c ? Math.round(e.risk * 100) : 0, level: c ? e.level : 0, detail: e.detail, seen: !!(c && e.at), snoozed: e.snooze > now ? Math.ceil((e.snooze - now) / 60e3) : 0, on: this.store.cfg.checks[k].on };
    const pr = c ? this.progress() : 0, ps = s.print_stats || {};
    return {
      printer: Object.assign({ name: this.store.cfg.printer.name }, this.state), temps: temp,
      print: c ? { id: c.print.id, file: c.print.file, layer: c.layer, layers: c.meta.layer_count || 0, progress: Math.round(pr * 1000) / 10, elapsed: Math.round(ps.total_duration || 0), left: c.meta.estimated_time && ps.print_duration ? Math.max(0, Math.round(c.meta.estimated_time * (1 - pr))) : null, recording: c.recs.length, state: ps.state, heating: !(ps.print_duration > 0), scanning: !!this.scanState(s), z: this.ctx().z, crash: !!c.crash } : null,
      checks, alerts: this.alerts.filter((a) => ['open', 'pausing', 'paused'].includes(a.status) && (now - a.at < 864e5) && (a.status !== 'paused' || (c && a.printId === c.print.id && ps.state === 'paused'))).slice(0, 10), armed: this.store.cfg.policy.armed, scan: { macro: !!s[SCAN], on: !!(s[SCAN] && Number(s[SCAN].enabled)) },
      cams: Object.fromEntries(Object.entries(this.cams).map(([k, x]) => [k, { on: x.configured, live: !!x.fresh(), error: x.fresh() ? '' : x.error, fps: Math.round(x.fps), problem: this.seen && this.seen[k] && now - this.seen[k].at < 60e3 ? this.seen[k].bad : '' }])),
      parts: c ? this.parts() : [], dots: c ? this.dots.slice(-600) : [], boxes: this.boxes && now - this.boxes.at < 20e3 ? this.boxes.list.map((b) => b.box) : [], pos: s.motion_report && s.motion_report.live_position ? s.motion_report.live_position.slice(0, 3).map((x) => Math.round(x * 10) / 10) : null,
      vision: this.lastVision && now - this.lastVision.at < 900e3 ? { at: this.lastVision.at, status: this.lastVision.status, reason: this.lastVision.reason } : null,
      ai: { detector: this.ai.status.detector, vision: Object.assign({ set: this.ai.hasVision, pull: this.ai.pullView() }, this.ai.status.vision) }, events: c ? c.print.events.slice(-60).reverse() : [],
    };
  }
  /** Old results, today's settings. With recheck, the detector looks at the video again. */
  async replay(id, recheck, step) {
    const p = this.library.get(id); let rows = this.library.rows(id, 'checks');
    if (recheck) {
      const fresh = []; const n = Math.max(this.store.cfg.ai.fastEvery, Math.ceil((p.seconds || 0) / 1500));
      for (let i = 0; i < p.parts.length; i++) {
        const f = this.library.file(id, 'overview.' + i + '.mp4'); if (!f) continue;
        for (let t = 0; t < p.parts[i].length; t += n) {
          const pic = await image.ff(['-ss', String(t), '-i', f, '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1']).catch(() => null); if (!pic) continue;
          const d = await this.ai.detect(pic); fresh.push({ t: p.parts[i].start + t, k: 'fast', p: d.p }); if (step) step((p.parts[i].start + t) / (p.seconds || 1));
        }
      }
      const first = rows.find((r) => r.k === 'fast'); const from = first ? first.t : 0;
      rows = rows.filter((r) => r.k !== 'fast').concat(fresh.filter((r) => r.t >= from)).sort((a, b) => a.t - b.t);
    }
    return replay(rows.map((r) => Object.assign({}, r, { t: r.t * 1000 })), this.store.cfg.checks);
  }
}

/** From a spot in the picture (0..1) to a spot on the bed (mm), through the four corners. */
function toBed(q, bed, u, v) {
  const to = [[0, 0], [bed.bedX, 0], [bed.bedX, bed.bedY], [0, bed.bedY]], A = [], y = [];
  for (let i = 0; i < 4; i++) { const [a, b] = q[i], [X, Y] = to[i]; A.push([a, b, 1, 0, 0, 0, -a * X, -b * X]); y.push(X); A.push([0, 0, 0, a, b, 1, -a * Y, -b * Y]); y.push(Y); }
  for (let i = 0; i < 8; i++) {
    let p = i; for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (Math.abs(A[p][i]) < 1e-9) return null;
    [A[i], A[p]] = [A[p], A[i]]; [y[i], y[p]] = [y[p], y[i]];
    for (let r = 0; r < 8; r++) if (r !== i) { const f = A[r][i] / A[i][i]; for (let k = i; k < 8; k++) A[r][k] -= f * A[i][k]; y[r] -= f * y[i]; }
  }
  const h = y.map((n, i) => n / A[i][i]), w = h[6] * u + h[7] * v + 1; if (Math.abs(w) < 1e-9) return null;
  return [(h[0] * u + h[1] * v + h[2]) / w, (h[3] * u + h[4] * v + h[5]) / w];
}
module.exports = { Monitor, toBed, WARN, ACT };
