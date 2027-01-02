/* VoronCAM: watches, records and reports on a Klipper printer. No npm packages; ffmpeg does the video. */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const Store = require('./lib/store');
const Auth = require('./lib/auth');
const Moonraker = require('./lib/moonraker');
const Ai = require('./lib/ai');
const Library = require('./lib/library');
const Notify = require('./lib/notify');
const image = require('./lib/image');
const { Monitor } = require('./lib/monitor');
const channels = require('./lib/channels');
const { SmallFeed } = require('./lib/cameras');
const { Tuner, TuneError } = require('./lib/tune');
const { FilamentError } = require('./lib/filaments');
const Improve = require('./lib/improve');

const VERSION = fs.readFileSync(path.join(__dirname, 'VERSION'), 'utf8').trim();
const DATA = process.env.DATA_DIR || '/data';

if (process.argv.includes('--reset-login')) {
  fs.writeFileSync(path.join(DATA, 'reset-login'), '1');
  console.log('The login will be removed within 10 seconds. A new setup code then appears in the app\'s log.\nPrints and settings are kept.');
  process.exit(0);
}

const lines = [];
function log(m) { const l = new Date().toISOString() + ' ' + m; console.log(l); lines.push({ t: Date.now(), m: String(m).slice(0, 500) }); if (lines.length > 300) lines.shift(); }

function build() {
  const store = Store.open(DATA);
  const auth = Auth.create(store);
  const printer = Moonraker.create(() => store.cfg.printer.url, () => store.secret('moonrakerKey'));
  const ai = Ai.create(store, log), library = Library.open(store);
  const monitor = new Monitor({ store, printer, ai, library, log });
  const notify = Notify.create(store, { action: (id, what, who) => monitor.answer(id, what, who).catch((e) => log('button on the phone: ' + e.message)) }, log);
  monitor.notify = notify;
  const tuner = new Tuner({ store, printer, monitor, library, log }), improve = Improve.create({ store, ai, library, monitor, log, version: VERSION, lines });
  return { store, auth, printer, ai, library, monitor, notify, tuner, improve };
}

class Bad extends Error { constructor(m, status) { super(m); this.status = status || 400; } }

function start(port) {
  const app = build(), { store, auth, printer, ai, library, monitor, notify, tuner, improve } = app;
  const PUB = path.join(__dirname, 'public');
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
  const statics = new Map();
  for (const f of fs.readdirSync(PUB)) { const b = fs.readFileSync(path.join(PUB, f)); statics.set('/' + f, { b, type: TYPES[path.extname(f)] || 'application/octet-stream', gz: /\.(html|js|css|svg|webmanifest)$/.test(f) ? { br: zlib.brotliCompressSync(b), gzip: zlib.gzipSync(b, { level: 9 }) } : null, tag: '"' + crypto.createHash('sha256').update(b).digest('base64url').slice(0, 20) + '"' }); }
  statics.set('/', statics.get('/index.html')); statics.set('/panel', statics.get('/index.html'));
  const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ";

  const json = (res, o, code) => {
    let b = Buffer.from(JSON.stringify(o)); const h = { 'content-type': 'application/json', 'cache-control': 'no-store' };
    if (b.length > 4096 && /\bgzip\b/.test(res.req.headers['accept-encoding'] || '')) { b = zlib.gzipSync(b, { level: 4 }); h['content-encoding'] = 'gzip'; h.vary = 'accept-encoding'; }
    h['content-length'] = b.length; res.writeHead(code || 200, h); res.end(b);
  };
  function body(req, max = 256 * 1024) {
    return new Promise((ok, no) => {
      if (!/^application\/json\b/.test(req.headers['content-type'] || '')) return no(new Bad('Send JSON', 415));
      const p = []; let n = 0;
      req.on('data', (d) => { n += d.length; if (n > max) { no(new Bad('Too large', 413)); req.destroy(); } else p.push(d); });
      req.on('end', () => { try { const j = JSON.parse(Buffer.concat(p).toString('utf8') || '{}'); if (!j || typeof j !== 'object' || Array.isArray(j)) throw 0; ok(j); } catch (e) { no(new Bad('That was not valid JSON')); } });
      req.on('error', no);
    });
  }
  /** Files with byte ranges, so a video can be searched. */
  function sendFile(req, res, file, type, extra) {
    const st = fs.statSync(file), h = Object.assign({ 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'private, no-cache', 'last-modified': st.mtime.toUTCString() }, extra);
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || ''); let a = 0, b = st.size - 1, code = 200;
    if (m && (m[1] || m[2])) {
      if (m[1]) { a = +m[1]; if (m[2]) b = Math.min(b, +m[2]); } else a = Math.max(0, st.size - +m[2]);
      if (a > b || a >= st.size) { res.writeHead(416, { 'content-range': 'bytes */' + st.size }); return res.end(); }
      code = 206; h['content-range'] = 'bytes ' + a + '-' + b + '/' + st.size;
    }
    h['content-length'] = Math.max(0, b - a + 1); res.writeHead(code, h);
    if (req.method === 'HEAD' || !st.size) return res.end();
    const s = fs.createReadStream(file, { start: a, end: b }); s.on('error', () => res.destroy()); res.on('close', () => s.destroy()); s.pipe(res);
  }

  const small = (req) => /Mobi/.test(req.headers['user-agent'] || '');
  /*
   * The live picture: one request for one picture. The page asks for the next one when it has shown the
   * last, so a slow phone simply gets fewer, and nothing stays open when someone leaves the page.
   */
  const smallFeeds = Object.fromEntries(Object.entries(monitor.cams).map(([k, c]) => [k, new SmallFeed(c, (f) => image.jpeg(f, {}, 800, 7))]));
  let waiting = 0;
  async function frame(req, res, id, after, small) {
    const cam = monitor.cams[id];
    if (!cam || !cam.configured) throw new Bad('That camera is not set up', 404);
    cam.want('view', 25e3);
    if (!cam.frame || cam.count === after) { // wait for the next one, but not forever
      if (waiting > 60) throw new Bad('Too many people are watching', 429);
      waiting++; const gone = new Promise((r) => res.on('close', r));
      try { await Promise.race([cam.next(8000).catch(() => {}), gone]); } finally { waiting--; }
      if (res.destroyed) return;
    }
    const age = Date.now() - cam.at;
    if (!cam.frame || age > 600e3) throw new Bad(cam.error || 'The camera is starting', 503);
    if (cam.count === after) { res.writeHead(204, { 'x-age': String(age), 'cache-control': 'no-store' }); return res.end(); }
    const p = small ? await smallFeeds[id].get() : { n: cam.count, frame: cam.frame };
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': p.frame.length, 'cache-control': 'no-store', 'x-frame': String(p.n), 'x-age': String(age) }); res.end(p.frame);
  }

  const slim = (p) => ({ id: p.id, file: p.file, started: p.started, ended: p.ended, status: p.status, duration: p.duration, material: p.material, filament: p.filament, layer: p.layer, layers: p.meta && p.meta.layer_count, alerts: (p.alerts || []).filter((a) => a.check !== 'camera').length, warnings: ((p.perf && p.perf.notes) || []).filter((n) => n.good === false).length, missed: (p.missed || []).length, keep: p.keep, note: p.note, cause: p.cause, bytes: p.bytes, tune: p.tune || '', even: p.quality ? p.quality.even : null, video: !!(p.parts && p.parts.length), timelapse: !!p.timelapse, ready: !!p.ready, thumb: !!library.file(p.id, 'thumb.jpg') });
  const CAUSES = ['', 'adhesion', 'spaghetti', 'warping', 'layer shift', 'clog', 'ran out', 'blob', 'printer stopped', 'my choice', 'other'];

  /** Trends and totals over all prints. */
  function stats() {
    const ps = library.list().filter((p) => p.ended && !p.tune), by = {}, causes = {};
    let good = 0, bad = 0, secs = 0, meters = 0;
    for (const p of ps) {
      const ok = p.status === 'completed' && !p.cause, my = p.cause === 'my choice' || (p.status === 'cancelled' && !p.cause);
      if (!my) { if (ok) good++; else bad++; const m = by[p.material || 'unknown'] = by[p.material || 'unknown'] || { good: 0, bad: 0 }; ok ? m.good++ : m.bad++; }
      const c = p.cause || (p.status === 'completed' || my ? '' : p.status); if (c && c !== 'my choice') causes[c] = (causes[c] || 0) + 1;
      secs += p.duration || 0; meters += (p.perf && p.perf.filament.usedM) || 0;
    }
    const trend = ps.filter((p) => p.perf).slice(0, 60).reverse().map((p) => ({ id: p.id, file: p.file, t: p.started, ok: p.status === 'completed', gantry: p.perf.gantry && p.perf.gantry.before, passes: p.perf.gantry && p.perf.gantry.passes, probe: p.perf.probe && p.perf.probe.avg, mesh: p.perf.mesh && p.perf.mesh.range, hotend: p.perf.heat.extruder && p.perf.heat.extruder.std, bed: p.perf.heat.heater_bed && p.perf.heat.heater_bed.std, prep: p.perf.time.prep, even: p.quality ? p.quality.even : null, filament: p.filament || p.material || '' }));
    const models = {}; for (const p of library.list()) for (const [m, a] of Object.entries(p.ai || {})) { const o = models[m] = models[m] || { n: 0, ms: 0, max: 0, fail: 0, right: 0, wrong: 0 }; for (const k of ['n', 'ms', 'fail', 'right', 'wrong']) o[k] += a[k] || 0; o.max = Math.max(o.max, a.max || 0); }
    // what the marks say about the thresholds
    const marked = []; for (const p of ps) for (const a of p.alerts || []) if (a.verdict && !['camera', 'crash', 'range', 'ai', 'disk'].includes(a.check)) marked.push({ check: a.check, verdict: a.verdict, peak: a.peak });
    const fresh = () => ({ right: 0, wrong: 0, missed: 0, near: 0, r: [], w: [] }), checks = {}; for (const p of ps) for (const m of p.missed || []) if (m.check) { const c = checks[m.check] = checks[m.check] || fresh(); c.missed++; if (m.risk >= 0.2) c.near++; }
    for (const m of marked) { const c = checks[m.check] = checks[m.check] || fresh(); c[m.verdict]++; (m.verdict === 'right' ? c.r : c.w).push(m.peak); }
    for (const [k, c] of Object.entries(checks)) {
      if (c.wrong >= 3 && c.wrong > c.right) c.hint = 'More false alarms than real ones. Lower the sensitivity a step' + (c.r.length ? ' and replay a real failure to make sure it is still caught.' : '.');
      else if (c.missed >= 2 && c.missed > c.wrong) c.hint = k === 'bed' ? 'It misses things. Try another question or a bigger model.' : c.near * 2 >= c.missed ? 'It misses things it was already worried about. Raise the sensitivity a step, then look at a good print with today\'s settings.' : 'It misses things it did not see at all, so more sensitivity will not help. Try another question or a bigger model, and check the camera\'s view.';
      else if (c.right >= 3 && !c.wrong && !c.missed) c.hint = 'No false alarms so far.'; delete c.r; delete c.w;
    }
    return { good, bad, cancelled: ps.length - good - bad, seconds: secs, meters: Math.round(meters), by, causes, trend, checks, models };
  }

  /** Marked pictures with their labels, for training a detector on this printer later. */
  function dataset(res) {
    res.writeHead(200, { 'content-type': 'application/x-tar', 'content-disposition': 'attachment; filename="voroncam-marked-pictures.tar"' });
    const add = (name, b) => { const h = Buffer.alloc(512); h.write(name, 0, 100); h.write('0000644\0' + '0000000\0' + '0000000\0', 100); h.write(b.length.toString(8).padStart(11, '0') + '\0', 124); h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136); h.write('        ', 148); h.write('0', 156); h.write('ustar\0' + '00', 257); let s = 0; for (const x of h) s += x; h.write(s.toString(8).padStart(6, '0') + '\0 ', 148); res.write(h); res.write(b); res.write(Buffer.alloc((512 - b.length % 512) % 512)); };
    const labels = [];
    for (const p of library.list()) for (const a of p.alerts || []) { if (!a.verdict || !a.pic) continue; const f = library.file(p.id, 'pics/' + a.pic); if (!f) continue; const n = 'pictures/' + p.id + '-' + a.pic; add(n, fs.readFileSync(f)); labels.push({ picture: n, check: a.check, verdict: a.verdict, boxes: a.boxes || [], text: a.text }); }
    for (const p of library.list()) for (const r of Object.keys(p.marks || {}).length ? monitor.looks(p.id) : []) { const f = r.mark && r.pic && library.file(p.id, 'looks/' + r.pic); if (!f) continue; const n = 'pictures/' + p.id + '-look-' + r.pic; add(n, fs.readFileSync(f)); labels.push({ picture: n, question: r.kind, answer: r.v, model: r.model, verdict: r.mark }); }
    for (const p of library.list()) for (const x of p.missed || []) { const f = library.file(p.id, 'pics/' + x.pic); if (!f) continue; const n = 'pictures/' + p.id + '-' + x.pic; add(n, fs.readFileSync(f)); labels.push({ picture: n, check: x.check, question: x.kind, verdict: 'missed', what: x.what, text: x.note }); }
    add('labels.json', Buffer.from(JSON.stringify(labels, null, 1))); res.end(Buffer.alloc(1024));
  }

  let update = { latest: '', at: 0 };
  async function checkUpdate() {
    if (!store.cfg.updates.check) { update = { latest: '', at: 0 }; return; }
    try { const r = await fetch('https://raw.githubusercontent.com/leonidis2013/VoronCAM/main/VERSION', { signal: AbortSignal.timeout(8000) }); const v = (await r.text()).trim(); if (r.ok && /^\d{4}\.\d{2}\.\d{2}$/.test(v)) update = { latest: v, at: Date.now() }; } catch (e) { /* offline */ }
  }
  /*
   * Testing the vision AI can take minutes the first time, longer than a web request should. So it runs
   * by itself and the page asks how far it is.
   */
  let tryout = null;
  function tryVision(cam, kind, prompt) {
    if (tryout && tryout.running) return tryout;
    kind = kind || (cam === 'nozzle' ? 'nozzle' : 'overview'); const t = tryout = { running: true, cam, kind, stage: 'Taking a picture', from: Date.now(), text: '', error: '', pic: '' };
    (async () => {
      await ai.ensure(true); const q = ai.pullView(); if (q) throw new Error(q.active ? 'The model is downloading first. Test again when it is done.' : q.error);
      const pic = await image.jpeg(await monitor.cams[cam].next(10000), store.cfg.cameras[cam], cam === 'nozzle' ? 768 : 896); t.pic = 'data:image/jpeg;base64,' + pic.toString('base64');
      let mem = null; try { mem = await ai.memory(); } catch (e) { /* not Ollama, or an old one */ }
      if (mem && !mem.loaded) { t.stage = 'Loading the model into the memory of the AI server. The first time takes a while'; t.others = mem.others; await ai.warm(); }
      t.stage = 'The Jetson is looking at the picture'; const t1 = Date.now();
      const v = await ai.ask(kind, pic, Object.assign({ layer: 0, patience: 240e3 }, prompt == null ? {} : { prompt }, kind === 'overview' && monitor.cur ? monitor.ctx() : {}), { urgent: 5, maxAge: 240e3 });
      try { mem = await ai.memory(); } catch (e) { /* the same */ }
      const s = (Date.now() - t1) / 1000, slow = s > 25;
      t.ok = !slow; t.gpu = mem ? mem.gpu : null;
      t.text = ({ nozzle: 'Plastic flow: ' + v.flow, layer1: 'First layer: ' + String(v.adhesion).replace('_', ' '), scan: 'First layer: ' + String(v.adhesion).replace('_', ' '), bed: 'Bed: ' + v.bed, overview: 'Print: ' + v.status }[kind] + (v.blob ? ', blob on the nozzle' : '')) + ', ' + Math.round(v.confidence * 100) + '% sure. ' + v.reason;
      t.speed = 'Answered in ' + s.toFixed(1) + ' s' + (t.gpu === null ? '.' : ', ' + (t.gpu >= 99 ? 'fully on the GPU.' : t.gpu <= 1 ? 'on the CPU only.' : t.gpu + '% on the GPU.'));
      if (t.gpu !== null && t.gpu < 50) t.advice = 'Ollama is not using the GPU of its server. Give its container access to the GPU, then test again. On a Jetson it also needs JETSON_JETPACK=6 in its environment. The guide on GitHub has the steps.';
      else if (slow) t.advice = 'That is too slow to follow a first layer.' + (mem && mem.others && mem.others.length ? ' ' + mem.others.join(', ') + ' is in its memory too.' : '') + ' Try qwen3-vl:2b-instruct.';
    })().catch((e) => { t.error = e.message + (/too long/.test(e.message) ? '. Check on the AI server with "ollama ps" that the model runs on the GPU, or try a smaller model.' : ''); }).finally(() => { t.running = false; t.seconds = Math.round((Date.now() - t.from) / 1000); });
    return t;
  }

  /** The same saved pictures, shown to several models one after the other. */
  let versus = null; const versusFile = path.join(store.dir, 'compare.json'); try { versus = JSON.parse(fs.readFileSync(versusFile, 'utf8')); if (versus.running) { versus.running = false; versus.error = 'VoronCAM was restarted'; } } catch (e) { /* none yet */ }
  async function compare(b) {
    if ((versus && versus.running) || improve.scoring) throw new Bad('A comparison is already running', 409); if (monitor.cur) throw new Bad('Wait until the print is done. The checks need the AI server now.', 409);
    const have = await ai.models(), models = [...new Set((Array.isArray(b.models) ? b.models : []).map(String))].slice(0, 4), n = Math.max(3, Math.min(30, +b.count || 10));
    if (models.length < 2) throw new Bad('Choose two models or more'); for (const m of models) if (!have.includes(m)) throw new Bad(m + ' is not on the AI server');
    const all = library.list().filter((p) => !b.print || p.id === b.print).slice(0, 20).flatMap((p) => monitor.looks(p.id).filter((r) => r.pic && r.v).map((r) => Object.assign({ print: p.id, file: 'looks/' + r.pic }, r)))
      .concat(improve.examples().filter((x) => x.src === 'missed' && (!b.print || x.print === b.print)).map((x) => ({ print: x.print, file: x.file, kind: x.kind, layer: x.layer, at: x.at, v: null, mark: 'missed', what: x.what, blob: x.blob })));
    if (all.length < 3) throw new Bad('There are not enough saved pictures yet. The next print adds them.');
    // marked ones first, then the unusual ones, then an even spread of the rest
    const odd = (r) => (r.mark === 'missed' ? 5 : r.mark ? 3 : 0) + (r.v && /failed|warning|gaps|lifting|not_sticking|none|object/.test(Object.values(r.v).join()) ? 1 : 0), mixed = all.map((r, i) => [r, odd(r), (i * 0.618034) % 1]).sort((a, c) => c[1] - a[1] || a[2] - c[2]).map((x) => x[0]), pick = mixed.slice(0, Math.ceil(n / 2)).concat(mixed.slice(Math.ceil(n / 2)).sort((a, c) => (a.at * 0.618 % 1) - (c.at * 0.618 % 1)).slice(0, Math.floor(n / 2)));
    const j = versus = { running: true, at: Date.now(), models, done: 0, total: pick.length * models.length, rows: pick.map((r) => ({ print: r.print, file: r.file, kind: r.kind, layer: r.layer, was: r.v, mark: r.mark || '', what: r.what || '', blob: !!r.blob, by: r.model, out: [] })) };
    (async () => {
      for (const [k, m] of models.entries()) {
        j.stage = 'Loading ' + m; try { await ai.warm(m); } catch (e) { /* the first answer is then slower */ }
        for (const r of j.rows) {
          if (monitor.cur) throw new Error('Stopped, because a print started'); j.stage = m; const f = library.file(r.print, r.file); if (!f) { r.out[k] = { error: 'The picture is gone' }; j.done++; continue; }
          try { const v = await ai.ask(r.kind, fs.readFileSync(f), { model: m, patience: 120e3, quiet: true }, { urgent: 1, maxAge: 300e3 }); const { ms, model, ...said } = v; void model; r.out[k] = { ms, v: said }; const x = { src: r.mark, was: r.was, blob: r.blob }; if (r.mark && Improve.truth(x)) r.out[k].fits = Improve.fits(said, x); } catch (e) { r.out[k] = { error: e.message }; } j.done++;
        }
      }
    })().catch((e) => { j.error = e.message; }).finally(() => { j.running = false; try { fs.writeFileSync(versusFile, JSON.stringify(j), { mode: 0o600 }); } catch (e) { log(e.message); } });
    return j;
  }

  /** Two prints next to each other: close-ups, scores and every slicer setting that differs. */
  function sideBySide(a, b) {
    const one = (id) => { const p = library.get(id); if (!p) throw new Bad('That print is not here', 404); let s = null; try { s = JSON.parse(fs.readFileSync(path.join(library.dirOf(id), 'slicer.json'), 'utf8')); } catch (e) { /* not saved */ } const lt = {}; for (const r of library.rows(id, 'readings')) if (!(r[1] in lt)) lt[r[1]] = r[0]; return { p, s, view: { id, file: p.file, started: p.started, status: p.status, duration: p.duration, filament: p.filament || p.material, quality: p.quality || monitor.quality(id), snaps: library.rows(id, 'snaps'), layers: lt, cams: [...new Set((p.parts || []).flatMap((q) => q.cams))], pa: p.perf ? p.perf.motion.pressureAdvance : null, hot: p.perf && p.perf.heat.extruder ? p.perf.heat.extruder.target : null, bed: p.perf && p.perf.heat.heater_bed ? p.perf.heat.heater_bed.target : null, z: p.perf ? p.perf.motion.zOffset : null } }; };
    const A = one(a), B = one(b); let diff = null; if (A.s && B.s) diff = [...new Set(Object.keys(A.s).concat(Object.keys(B.s)))].filter((k) => A.s[k] !== B.s[k] && !/^(filament used|total|estimated|print_time)/.test(k)).sort().map((k) => [k, A.s[k] === undefined ? '' : A.s[k], B.s[k] === undefined ? '' : B.s[k]]);
    return { a: A.view, b: B.view, diff, same: diff ? Object.keys(A.s).length : 0 };
  }
  let stills = 0; // pictures cut from videos, a few at a time

  const jobs = new Map(); // replays that look at the video again

  async function api(req, res, p, url) {
    const post = req.method === 'POST';
    if (post) { // only this page may send changes
      const o = req.headers.origin; let ok = req.headers['x-voroncam'] === '1' && !/^(cross-site|same-site)$/.test(req.headers['sec-fetch-site'] || '');
      if (o) { try { ok = ok && new URL(o).host === String(req.headers.host); } catch (e) { ok = false; } }
      if (!ok) throw new Bad('Not allowed from there', 403);
    } else if (req.method !== 'GET' && req.method !== 'HEAD') throw new Bad('Not allowed', 405);

    /* before sign-in */
    if (p === '/api/auth/status') return json(res, Object.assign({ version: VERSION }, auth.status(req)));
    if (p === '/api/auth/setup' && post) { await auth.setup(req, res, await body(req, 8192)); return json(res, { ok: true }); }
    if (p === '/api/auth/login' && post) { await auth.login(req, res, await body(req, 8192)); return json(res, { ok: true }); }
    if (p === '/api/auth/passkey/options' && post) return json(res, auth.passkeyOptions(req, null));
    if (p === '/api/auth/passkey/login' && post) { auth.passkeyLogin(req, res, await body(req, 32768)); return json(res, { ok: true }); }

    // a panel's key is looked at first: a panel never uses the cookie
    const wall = req.headers.authorization || url.searchParams.has('t') ? auth.panel(req, url) : null;
    const me = wall ? null : auth.session(req);
    if (!me && !wall) throw new Bad('Sign in first', 401);
    if (wall && !(wall.ticket ? !post && /^\/api\/(cam|media|look)\/|^\/api\/print\/[^/]+\/still$/.test(p) : /^\/api\/(state|panel|pens|live-values|bed|control|prints|stats|looks|look\/.+|side-by-side|cam\/.+|media\/.+|alert\/.+)$/.test(p) || (!post && /^\/api\/print\/[^/]+(\/(readings|series|checks|console|replay|looks|snaps|scan|still))?$/.test(p)))) throw new Bad('A panel cannot do that. Use VoronCAM on a phone or computer.', 403);
    if (p === '/api/panel') return json(res, { ticket: wall ? wall.newTicket() : '', bed: [store.cfg.printer.bedX, store.cfg.printer.bedY], cameras: { overview: store.cfg.cameras.overview, nozzle: store.cfg.cameras.nozzle } });

    let q; if (p === '/api/state') return json(res, Object.assign({ version: VERSION, update: update.latest && update.latest > VERSION ? update.latest : '', waiting: { tuning: wall ? 0 : tuner.waiting().length } }, monitor.view()));
    if (p === '/api/auth/logout' && post) { auth.logout(req, res, me); return json(res, { ok: true }); }
    if (p === '/api/auth/confirm' && post) { await auth.confirm(req, me, await body(req, 8192)); return json(res, { ok: true }); }
    if (p === '/api/auth/passkey/new' && post) return json(res, auth.passkeyOptions(req, me));
    if (p === '/api/auth/passkey/add' && post) { auth.passkeyAdd(req, me, await body(req, 65536)); return json(res, { ok: true }); }
    if (p === '/api/auth/passkey/remove' && post) { const b = await body(req, 8192); auth.passkeyRemove(req, me, String(b.id)); if (!auth.overview(req, me).passkeys.length && store.cfg.security.passkeyRemote) store.save({ security: { passkeyRemote: false } }); return json(res, { ok: true }); }
    if (p === '/api/auth/password' && post) { await auth.setPassword(req, me, await body(req, 8192)); return json(res, { ok: true }); }
    if (p === '/api/auth/sessions/end' && post) { auth.endSession(me, String((await body(req, 4096)).id)); return json(res, { ok: true }); }
    if (p === '/api/auth/panel/new' && post) return json(res, { key: auth.panelNew(req, me, (await body(req, 4096)).name) });
    if (p === '/api/auth/panel/remove' && post) { auth.panelRemove(req, String((await body(req, 4096)).id)); return json(res, { ok: true }); }
    if (p === '/api/security') return json(res, Object.assign(auth.overview(req, me), { passkeyRemote: store.cfg.security.passkeyRemote }));

    if (p === '/api/settings' && !post) return json(res, { cfg: store.cfg, secrets: store.hasSecrets(), notify: notify.status, usage: library.usage(), hasRef: fs.existsSync(monitor.refFile), log: lines.slice(-80).reverse() });
    if (p === '/api/settings' && post) {
      const b = await body(req), was = JSON.stringify(store.cfg.cameras), wasUrl = store.cfg.printer.url;
      // anything that decides where keys are sent, or who gets in, needs a recent confirmation
      const c = store.cfg, x = b.cfg || {}, moved = (a, v) => v !== undefined && String(v).replace(/\/+$/, '') !== a;
      if (b.secrets || x.security || (x.printer && moved(c.printer.url, x.printer.url) && store.secret('moonrakerKey')) || (x.notify && ((moved(c.notify.haUrl, x.notify.haUrl) && store.secret('haToken')) || (moved(c.notify.ntfyUrl, x.notify.ntfyUrl) && store.secret('ntfyToken')))) || (x.ai && moved(c.ai.visionUrl, x.ai.visionUrl) && store.secret('aiKey'))) auth.needFresh(me);
      if (x.security && x.security.passkeyRemote && !auth.overview(req, me).passkeys.length) throw new Bad('Add a passkey first');
      try { store.save(x); for (const [k, v] of Object.entries(b.secrets || {})) store.setSecret(k, typeof v === 'string' ? v : ''); } catch (e) { throw new Bad(e.message); }
      monitor.engine.checks = store.cfg.checks;
      if (was !== JSON.stringify(store.cfg.cameras) || wasUrl !== store.cfg.printer.url) {
        for (const cam of Object.values(monitor.cams)) cam.restart();
        const o = JSON.parse(was).nozzle, n = store.cfg.cameras.nozzle; if (o.rotate !== n.rotate || o.flipH !== n.flipH || o.flipV !== n.flipV || o.stream !== n.stream) { fs.rmSync(monitor.refFile, { force: true }); monitor.ref = null; }
        monitor.names = null;
      }
      if (x.ai || (b.secrets && b.secrets.aiKey)) ai.ensure(true).catch(() => {}); // fetches the chosen model if it is missing
      return json(res, { ok: true, cfg: store.cfg, secrets: store.hasSecrets() });
    }
    if (p === '/api/find' && post) { // asks the printer for its cameras and bed
      if (!printer.configured()) throw new Bad('Enter the printer\'s address first');
      const info = await printer.get('/server/info'), cams = (await printer.webcams()).filter((w) => w.enabled !== false).map((w) => ({ name: w.name, stream: w.stream_url || '', snapshot: w.snapshot_url || '', rotate: w.rotation || 0, flipH: !!w.flip_horizontal, flipV: !!w.flip_vertical }));
      let bed = null, macros = [];
      try { const o = await printer.query({ toolhead: 'axis_maximum' }), m = o.toolhead.axis_maximum; bed = [Math.round(m[0]), Math.round(m[1])]; macros = (await printer.objects()).filter((x) => x.startsWith('gcode_macro ')).map((x) => x.slice(12)).filter((x) => /FILAMENT|M600|RUNOUT/i.test(x) && !x.startsWith('_')).map((x) => x.toUpperCase()); } catch (e) { /* klipper is not ready */ }
      return json(res, { klippy: info.klippy_state, cams, bed, macros, sensor: Object.keys(monitor.s).some((k) => /^filament_/.test(k)) });
    }
    if (p.startsWith('/api/test/') && post) {
      const w = p.slice(10);
      if (w === 'detector') { await ai.detectorHealth(); const pic = await image.jpeg(await monitor.cams.overview.next(), store.cfg.cameras.overview, 1280); const d = await ai.detect(pic); return json(res, { ok: true, text: 'Working (' + d.ms + ' ms). Current score: ' + Math.round(d.p * 100) + '%' }); }
      if (w === 'models') return json(res, { ok: true, models: await ai.models() });
      if (w === 'model') { await ai.ensure(true); return json(res, { ok: true, pull: ai.pullView() }); }
      if (w === 'vision' || w === 'nozzle') { if (!ai.hasVision) throw new Bad('Enter the address of the AI server first'); return json(res, tryVision(w === 'nozzle' ? 'nozzle' : 'overview')); }
      if (w === 'prompt') { if (!ai.hasVision) throw new Bad('Enter the address of the AI server first'); const b = await body(req, 16384); if (!Ai.P[b.kind]) throw new Bad('Unknown question'); return json(res, tryVision(['layer1', 'scan', 'nozzle'].includes(b.kind) ? 'nozzle' : 'overview', b.kind, String(b.text || '').slice(0, 4000))); }
      if (w === 'phones') return json(res, { ok: true, services: await notify.services() });
      if (w === 'alert') { let pic = null; try { pic = await image.jpeg(await monitor.cams.overview.next(5000), store.cfg.cameras.overview, 768); } catch (e) { /* without a picture */ } const r = await notify.send({ id: crypto.randomBytes(6).toString('hex'), level: 1, title: 'VoronCAM test', text: 'Alerts reach this phone.', picture: pic, buttons: [] }); if (!r.sent) throw new Bad(r.failed[0] || 'No way to send alerts is set up yet'); return json(res, { ok: true, text: 'Sent' }); }
      throw new Bad('Not found', 404);
    }
    if (p === '/api/test/progress') return json(res, Object.assign({}, tryout, tryout && tryout.running ? { seconds: Math.round((Date.now() - tryout.from) / 1000) } : {}));
    if (p === '/api/prompts') return json(res, { prompts: Object.fromEntries(Object.keys(Ai.P).map((k) => [k, { text: Ai.P[k].text, answers: Ai.allowed(k) }])) });
    if (p === '/api/ai-log') return json(res, ai.book());
    if (p === '/api/looks') return json(res, { looks: monitor.recent.map((r) => { const o = Object.assign({}, r, { inline: !!r.inline }), pr = r.print && library.get(r.print); if (pr && pr.marks && pr.marks[r.id]) o.mark = pr.marks[r.id]; return o; }) });
    if ((q = /^\/api\/look\/([a-f0-9]{8})\.jpg$/.exec(p))) { const r = monitor.recent.find((x) => x.id === q[1] && x.inline); if (!r) throw new Bad('Not found', 404); res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': r.inline.length, 'cache-control': 'no-store' }); return res.end(r.inline); }
    if (p === '/api/compare-models') { if (post) await compare(await body(req, 8192)); return json(res, versus || {}); }
    if (p === '/api/missed' && post) { const b = await body(req, 8192); if (b.remove) { improve.unmiss(b.print, String(b.remove)); return json(res, { ok: true }); } return json(res, { ok: true, missed: await improve.miss(b) }); }
    if (p === '/api/score-question') { if (post) { const b = await body(req, 16384); if (b.stop) improve.stopScore(); else improve.score(b, versus && versus.running); } return json(res, Object.assign({ counts: improve.count() }, improve.view())); }
    if (p === '/api/report' && post) return json(res, await improve.report(await body(req, 8192)));
    if (p === '/api/side-by-side') return json(res, sideBySide(String(url.searchParams.get('a')), String(url.searchParams.get('b'))));
    if (p === '/api/tune' && !post) return json(res, tuner.view());
    if (p.startsWith('/api/tune/')) {
      const w = p.slice(10); if ((q = /^pic\/([a-f0-9]{10})\/(\d{1,2}\.jpg)$/.exec(w))) { const f = tuner.pic(q[1], q[2]); if (!f) throw new Bad('Not found', 404); return sendFile(req, res, f, 'image/jpeg', { 'cache-control': 'private, max-age=86400' }); }
      if (!post) throw new Bad('Not found', 404); const b = await body(req, 16384);
      try {
        if (w === 'plan') { const r = tuner.plan(String(b.test), b); return json(res, b.file ? { gcode: r.gcode } : { samples: r.samples, views: r.views, filament: r.filament }); }
        if (w === 'printed') return json(res, { list: tuner.printed() });
        if (w === 'start') { if (auth.client(req).remote) throw new Bad('A test heats and moves the printer, so it can only be started from your home network.', 403); log('tuning: ' + String(b.test).slice(0, 10) + ' started from ' + auth.client(req).ip); try { await tuner.start(String(b.test), b); } catch (e) { if (e.bed) return json(res, { error: e.message, bed: true }, 409); throw e; } }
        else if (w === 'stop') await tuner.cancel(); else if (w === 'aim') await tuner.aim(String(b.id), +b.n, b.spot); else if (w === 'turn') tuner.turn(b.axis); else if (w === 'choose') tuner.choose(String(b.id), b.value, b.fid); else if (w === 'size') tuner.sized(String(b.id), b.size, b.fid); else if (w === 'use') await tuner.use(String(b.id)); else if (w === 'filament-save') tuner.filaments.put(b); else if (w === 'filament-use') tuner.filaments.use(String(b.id || '')); else if (w === 'filament-fine') tuner.filaments.fine(String(b.id), String(b.key)); else if (w === 'filament-delete') tuner.filaments.remove(String(b.id)); else if (w === 'skip') tuner.skip(String(b.id)); else if (w === 'step') { try { tuner.steps.set(String(b.key), b); } catch (e) { throw new Bad(e.message); } } else if (w === 'delete') tuner.remove(String(b.id)); else throw new Bad('Not found', 404);
      } catch (e) { if (e instanceof TuneError || e instanceof FilamentError) throw new Bad(e.message); throw e; }
      return json(res, tuner.view());
    }
    if (p === '/api/pens') return json(res, { pens: monitor.channels(), graphs: store.cfg.graphs });
    if (p === '/api/live-values') {
      const k = (url.searchParams.get('keys') || '').split(',').filter(channels.validKey).slice(0, 80), from = +url.searchParams.get('from') || 0;
      const rows = monitor.ring.filter((x) => x.t > from); return json(res, { now: Date.now(), series: channels.series(k, [], rows, 1200) });
    }
    if (p === '/api/bed' && post) return json(res, await monitor.lookAtBed());
    if (p === '/api/nozzle-view' && post) { await monitor.setRef(); return json(res, { ok: true }); }
    if (p === '/api/nozzle-view.jpg') { if (!fs.existsSync(monitor.refFile)) throw new Bad('Not saved yet', 404); return sendFile(req, res, monitor.refFile, 'image/jpeg'); }

    if (p === '/api/control' && post) {
      const b = await body(req, 8192), n = auth.client(req).ip; log('control: ' + String(b.do).slice(0, 20) + ' from ' + n);
      if (b.do === 'pause') await printer.pause(); else if (b.do === 'resume') await printer.resume(); else if (b.do === 'cancel') await printer.cancel(); else if (b.do === 'skip') await monitor.skipPart(String(b.name), 'page'); else throw new Bad('Unknown action');
      return json(res, { ok: true });
    }
    let m;
    if ((m = /^\/api\/alert\/([a-f0-9]{12})\/(pause|fine|skip|close)$/.exec(p)) && post) return json(res, await monitor.answer(m[1], m[2], 'page').catch((e) => { throw new Bad(e.message, 409); }));
    if ((m = /^\/api\/cam\/(overview|nozzle)$/.exec(p))) return await frame(req, res, m[1], +(url.searchParams.get('after') || -1), auth.client(req).remote || url.searchParams.has('small'));
    if ((m = /^\/api\/cam\/(overview|nozzle)\.jpg$/.exec(p))) { const b = await image.jpeg(await monitor.cams[m[1]].next(), store.cfg.cameras[m[1]], 1280); res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': b.length, 'cache-control': 'no-store' }); return res.end(b); }

    if (p === '/api/prints') return json(res, { prints: library.list().map(slim), usage: library.usage(), max: store.cfg.record.maxGB });
    if (p === '/api/stats') return json(res, stats());
    if (p === '/api/dataset.tar') return dataset(res);
    if ((m = /^\/api\/print\/(\d{8}-\d{6}-[a-z0-9]{4})(?:\/([a-z-]+))?$/.exec(p))) {
      const pr = library.get(m[1]), what = m[2]; if (!pr) throw new Bad('That print is not here', 404);
      if (!what && !post) { const o = Object.assign({}, pr); delete o.perfState; return json(res, Object.assign(o, { live: !!(monitor.cur && monitor.cur.print.id === pr.id), log: fs.existsSync(path.join(library.dirOf(pr.id), 'klippy-tail.log')), causes: CAUSES })); }
      if (!what && post) {
        const b = await body(req); if (typeof b.note === 'string') pr.note = b.note.slice(0, 2000); if (CAUSES.includes(b.cause)) pr.cause = b.cause; if (typeof b.keep === 'boolean') pr.keep = b.keep;
        if (b.look) { monitor.mark(pr.id, String(b.look), b.verdict); return json(res, { ok: true }); }
        if (b.alert) { const a = pr.alerts.find((x) => x.id === b.alert); if (!a || !['right', 'wrong', ''].includes(b.verdict)) throw new Bad('Not found', 404); a.verdict = b.verdict; const l = monitor.alerts.find((x) => x.id === a.id); if (l) l.verdict = b.verdict; }
        library.save(pr); return json(res, { ok: true });
      }
      if (what === 'readings') return json(res, library.rows(pr.id, 'readings').concat(monitor.cur && monitor.cur.print === pr ? monitor.cur.tele : []));
      if (what === 'series') { const k = (url.searchParams.get('keys') || '').split(',').filter(channels.validKey).slice(0, 80); return json(res, channels.series(k, library.rows(pr.id, 'readings').concat(monitor.cur && monitor.cur.print === pr ? monitor.cur.tele : []), library.rows(pr.id, 'values'), small(req) ? 500 : 1200)); }
      if (what === 'looks') return json(res, { looks: monitor.looks(pr.id), ai: pr.ai || {} });
      if (what === 'snaps') return json(res, { snaps: library.rows(pr.id, 'snaps'), quality: pr.quality || monitor.quality(pr.id) });
      if (what === 'scan' && post) {
        const b = await body(req, 1024), sc = pr.scan; if (!sc || sc.live || !library.rows(pr.id, 'scan').some((r) => r.pic)) throw new Bad('This print has no scan photos'); if (sc.again && sc.again.running) throw new Bad('Already looking', 409);
        if (b.trim) { if (!(sc.again && sc.again.ok)) throw new Bad('Let VoronCAM look for problems first'); return json(res, { removed: monitor.trimScan(pr.id) }); }
        if (monitor.cur) throw new Bad('Wait until the print is done. The checks need the AI server now.', 409); monitor.rescan(pr.id); return json(res, { ok: true });
      }
      if (what === 'scan') {
        const by = {}, old = {}; for (const r of library.rows(pr.id, 'spots')) by[r.t] = r; for (const r of library.rows(pr.id, 'checks')) if (r.scan) old[r.scan] = { adhesion: r.adhesion, confidence: r.confidence, reason: r.reason };
        return json(res, { scan: pr.scan || null, shots: library.rows(pr.id, 'scan').map((r) => { const s = by[r.t]; if (s) { Object.assign(r, { odd: s.odd, spot: true }); if (s.pic) r.pic = s.pic; if (s.v) r.v = s.v; } else if (old[r.pic]) r.v = old[r.pic]; if (r.pic && pr.scan && pr.scan.trimmed && !library.file(pr.id, 'scan/' + r.pic)) delete r.pic; return r; }) });
      }
      if (what === 'still') {
        const t = +url.searchParams.get('t'), c = url.searchParams.get('cam') === 'nozzle' ? 'nozzle' : 'overview'; if (!Number.isFinite(t) || !pr.ready) throw new Bad('Not found', 404); if (stills > 40) throw new Bad('Too many at once', 429);
        stills++; let b; try { b = await monitor.still(pr.id, c, t, url.searchParams.has('big') ? 1280 : 480); } finally { stills--; } if (!b) throw new Bad('There is no video of that moment', 404); res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': b.length, 'cache-control': 'private, max-age=86400' }); return res.end(b);
      }
      if (what === 'checks') return json(res, library.rows(pr.id, 'checks').map((r) => { delete r.boxes; return r; }));
      if (what === 'console') return json(res, library.rows(pr.id, 'console'));
      if (what === 'log') { const f = path.join(library.dirOf(pr.id), 'klippy-tail.log'); if (!fs.existsSync(f)) throw new Bad('No log was saved', 404); return sendFile(req, res, f, 'text/plain; charset=utf-8', { 'content-disposition': 'attachment; filename="klippy-' + pr.id + '.log"' }); }
      if (what === 'replay' && !post) { const r = jobs.has(pr.id) ? jobs.get(pr.id) : await monitor.replay(pr.id, false); return json(res, r.risks ? Object.assign({ missed: improve.caught(pr, r) }, r) : r); }
      if (what === 'replay' && post) {
        if ([...jobs.values()].some((j) => j.running)) throw new Bad('Another recording is being checked', 409);
        const j = { running: true, done: 0 }; jobs.set(pr.id, j);
        monitor.replay(pr.id, true, (f) => { j.done = Math.round(f * 100); }).then((r) => jobs.set(pr.id, Object.assign({ rechecked: true }, r)), (e) => jobs.set(pr.id, { error: e.message })).finally(() => setTimeout(() => jobs.delete(pr.id), 600e3).unref());
        return json(res, j);
      }
      if (what === 'delete' && post) { if (!pr.ended || monitor.finishing.has(pr.id)) throw new Bad('This print is still being recorded', 409); library.remove(pr.id); return json(res, { ok: true }); }
    }
    if ((m = /^\/api\/media\/([^/]+)\/(.+)$/.exec(p))) { const f = library.file(m[1], m[2]); if (!f) throw new Bad('Not found', 404); const dl = url.searchParams.has('download'); return sendFile(req, res, f, f.endsWith('.mp4') ? 'video/mp4' : 'image/jpeg', dl ? { 'content-disposition': 'attachment; filename="' + m[1] + '-' + path.basename(f) + '"' } : {}); }
    throw new Bad('Not found', 404);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('referrer-policy', 'no-referrer'); 
    res.setHeader('cross-origin-resource-policy', 'same-origin'); res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()'); res.setHeader('x-robots-tag', 'noindex, nofollow');
    try {
      const url = new URL(req.url, 'http://x'), p = decodeURIComponent(url.pathname);
      // only the panel page may be shown inside another page. It ignores the login cookie, so framing it gives nothing away.
      res.setHeader('content-security-policy', CSP + (p === '/panel' ? '*' : "'none'")); if (p !== '/panel') res.setHeader('x-frame-options', 'DENY');
      if (auth.client(req).https) res.setHeader('strict-transport-security', 'max-age=31536000');
      if (p === '/healthz') return json(res, { ok: true });
      if (p.startsWith('/api/')) return await api(req, res, p, url);
      let m;
      if ((m = /^\/pic\/([^/]+)\/([a-z0-9-]+\.jpg)$/.exec(p))) { const f = notify.checkLink('pic', m[1] + '/' + m[2], url.searchParams.get('e'), url.searchParams.get('s')) && library.file(m[1], 'pics/' + m[2]); if (!f) throw new Bad('This link has expired', 404); return sendFile(req, res, f, 'image/jpeg'); }
      if ((m = /^\/act\/([a-f0-9]{12})\/(pause|fine|skip)$/.exec(p)) && req.method === 'POST') { if (!notify.checkLink('act', m[1] + '/' + m[2], url.searchParams.get('e'), url.searchParams.get('s'))) throw new Bad('This link has expired', 403); await monitor.answer(m[1], m[2], 'phone').catch((e) => { throw new Bad(e.message, 409); }); return json(res, { ok: true }); }
      const f = statics.get(p); if (!f || (req.method !== 'GET' && req.method !== 'HEAD')) throw new Bad('Not found', 404);
      if (req.headers['if-none-match'] === f.tag) { res.writeHead(304); return res.end(); }
      const ae = req.headers['accept-encoding'] || '', enc = f.gz && (/\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : ''), out = enc ? f.gz[enc] : f.b;
      res.writeHead(200, Object.assign({ 'content-type': f.type, 'content-length': out.length, etag: f.tag, 'cache-control': 'no-cache', vary: 'accept-encoding' }, enc ? { 'content-encoding': enc } : {})); res.end(req.method === 'HEAD' ? undefined : out);
    } catch (e) {
      if (res.headersSent) return res.destroy();
      const known = e instanceof Bad || e instanceof Auth.Refused || e instanceof Moonraker.PrinterError || e instanceof Improve.Oops;
      if (!known && !(e instanceof URIError) && !/camera|detector|vision|AI server|Home Assistant|part|cannot be reached|took too long/i.test(e.message)) log('error: ' + (e.stack || e.message));
      if (e.retry) res.setHeader('retry-after', String(e.retry));
      const code = e instanceof Moonraker.PrinterError ? 502 : e.status || (e instanceof URIError ? 400 : 502);
      json(res, { error: e.message || 'Something went wrong', confirm: e instanceof Auth.Refused && e.status === 403 && /Confirm/.test(e.message) || undefined }, code);
    }
  });
  server.headersTimeout = 15000; server.requestTimeout = 60000; server.maxHeadersCount = 60;

  const timers = [
    setInterval(() => { auth.checkReset(); notify.listen(); }, 8000),
    setInterval(() => { const v = monitor.view(), worst = Object.entries(v.checks).sort((a, b) => b[1].risk - a[1].risk)[0], pr = v.print; notify.sensors({ status: v.printer.status, file: pr && pr.file, layer: pr && pr.layer, progress: pr ? Math.round(pr.progress) : 0, risk: pr && worst ? Math.round(worst[1].risk / 5) * 5 : 0, reason: v.alerts[0] ? v.alerts[0].title : '', problem: v.alerts.length > 0, bed: v.printer.bed }); }, 5000),
    setInterval(() => { ai.detectorHealth().catch(() => {}); if (ai.hasVision) ai.ensure().catch(() => {}); if (ai.hasVision && !monitor.cur && !ai.pullView()) ai.models().then(() => { if (ai.status.vision.ok === false) ai.status.vision = { ok: true, error: '', ms: 0, at: Date.now() }; }, (e) => { ai.status.vision = { ok: false, error: e.message, ms: 0, at: Date.now() }; }); }, 30000),
    setInterval(checkUpdate, 12 * 3600e3),
  ];
  checkUpdate(); setTimeout(() => ai.detectorHealth().catch(() => {}), 3000).unref();
  monitor.start();
  server.listen(port, () => log('VoronCAM ' + VERSION + ' on port ' + server.address().port));
  const stop = async () => { timers.forEach(clearInterval); notify.stop(); ai.stop(); tuner.stop(); server.close(); server.closeAllConnections(); await monitor.stop(); };
  return Object.assign(app, { server, stop });
}

if (require.main === module) {
  process.on('unhandledRejection', (e) => log('unhandled: ' + ((e && e.stack) || e)));
  const app = start(Number(process.env.PORT) || 8080);
  let going = false; const bye = () => { if (going) return; going = true; log('stopping, closing the recording'); app.stop().finally(() => process.exit(0)); setTimeout(() => process.exit(1), 25000); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
module.exports = { start, VERSION };
