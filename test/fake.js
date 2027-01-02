/* A pretend printer with two cameras, plus a pretend detector, vision model and Home Assistant. */
'use strict';
const http = require('http');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const con = require('./console.json');
const scene = require('./scene');
const toJpeg = (p) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', p.w + 'x' + p.h, '-i', 'pipe:0', '-vf', 'format=yuvj420p', '-q:v', '3', '-f', 'mjpeg', 'pipe:1'], { input: p.g, maxBuffer: 1e8 });

const paint = (vf, src = 'color=c=0x1c2326:s=1280x720') => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', src, '-frames:v', '1', '-vf', vf, '-q:v', '4', '-f', 'mjpeg', 'pipe:1'], { maxBuffer: 1e8 });
const R = (x, y, w, h, c) => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${c}:t=fill`;
function pictures() {
  const over = [], noz = [];
  for (let i = 0; i < 8; i++) {
    const x = 380 + Math.round(180 * Math.sin(i * 0.8));
    over.push(paint([R(0, 0, 1280, 60, '0x3a4448'), R(120, 420, 1040, 300, '0x2c3437'), ...[0, 1, 2, 3, 4].flatMap((k) => [R(120, 440 + k * 50, 1040, 2, '0x3d484c'), R(200 + k * 220, 420, 2, 300, '0x3d484c')]), R(450, 470, 130, 60, '0x25a69a'), R(640, 470, 130, 60, '0x25a69a'), R(830, 470, 130, 60, '0x25a69a'), R(0, 250, 1280, 26, '0x778488'), R(x, 170, 130, 250, '0x4aa8dc'), R(x + 30, 200, 70, 70, '0x10181b'), R(x + 52, 420, 26, 40, '0xd9b25f')].join(',') + ',noise=alls=6:allf=t'));
    noz.push(paint([R(0, 300, 1280, 420, '0x39474a'), ...Array.from({ length: 16 }, (_, k) => R(0, 310 + k * 26 + (i % 4) * 5, 1280, 9, '0x5c7074')), R(180, 0, 680, 200, '0xb98f3a'), ...Array.from({ length: 22 }, (_, k) => R(190 + k * 30, 0, 9, 195, '0xe6c878')), R(440, 200, 160, 70, '0x6d5a2c'), R(490, 270, 60, 34, '0x3b3018'), R(0, 300, 500, 10, '0x7ff0e0')].join(',') + ',noise=alls=5:allf=t'));
  }
  const tangle = Array.from({ length: 90 }, (_, k) => R(420 + (k * 97) % 420, 330 + (k * 53) % 190, k % 2 ? 60 : 4, k % 2 ? 4 : 50, k % 3 ? '0x8fd8d0' : '0xd6f5f1')).join(',');
  const fail = over.map((b) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0', '-vf', tangle, '-f', 'mjpeg', 'pipe:1'], { input: b, maxBuffer: 1e8 }));
  const blob = noz.map((b) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0', '-vf', R(300, 60, 480, 300, '0x25a69a'), '-f', 'mjpeg', 'pipe:1'], { input: b, maxBuffer: 1e8 }));
  // the same place with a loose strand on it
  const strand = Array.from({ length: 60 }, (_, k) => R(700 + k * 6, 560 + Math.round(50 * Math.sin(k / 5) + 20 * Math.sin(k / 2)), 8, 8, '0xf0fffb')).join(',');
  const flaw = noz.map((b) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0', '-vf', strand, '-f', 'mjpeg', 'pipe:1'], { input: b, maxBuffer: 1e8 }));
  return { over, noz, fail, blob, flaw };
}
const json = (res, o, c) => { res.writeHead(c || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
const read = (req) => new Promise((ok) => { const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => ok(Buffer.concat(b))); });
const listen = (h) => new Promise((ok) => { const s = http.createServer(h); s.listen(0, '127.0.0.1', () => ok(s)); });

async function world({ rate = 1 } = {}) {
  const pics = pictures(), w = { pics, calls: [], notes: [], models: ['qwen3-vl:4b-instruct', 'other:latest'], pulls: [], vram: 100, loaded: false, used: new Set(), states: {}, p: 0, answers: { overview: { status: 'ok', issue: 'none' }, layer1: { adhesion: 'good', blob: false }, nozzle: { flow: 'flowing', blob: false }, bed: { bed: 'clear' } }, overSet: 'over', nozSet: 'noz', camsOn: true, streams: 0, asked: [] };
  const names = [['CUBE_ID_0', 90, 175], ['CUBE_ID_1', 175, 175], ['CUBE_ID_2', 260, 175]];
  const job = w.job = { state: 'standby', filename: '', total: 0, print: 0, used: 0, z: 0.2, t: 0, excluded: [], klippy: 'ready', msg: '', retries: 100 };
  let last = Date.now();
  const tick = setInterval(() => {
    const dt = (Date.now() - last) / 1000 * rate; last = Date.now();
    if (['printing', 'paused'].includes(job.state)) job.total += dt;
    if (job.state === 'printing' && job.total > 4) { job.print += dt; job.used += dt * 12; job.retries += 3; job.z = 0.2 + 0.2 * Math.floor(job.print / (w.layerSec || 12)); if (job.used >= 3000) { job.used = 3000; job.state = 'complete'; } }
  }, 100);
  w.start = (f) => { clearTimeout(w.tuneT); w.at = w.shot = null; Object.assign(job, { state: 'printing', filename: f || 'Cable clips_ASA_4m.gcode', total: 0, print: 0, used: 0, z: 0.2, excluded: [], begun: Date.now() / 1000 }); };
  /*
   * Runs a tuning test that was sent to it: the toolhead jumps from one stop to the next, and the nozzle
   * camera shows what a real one would see there. w.right is the value that prints best.
   */
  // the first layer scan: three passes over the parts, a little faster than the real thing
  w.macro = { enabled: 0, speed: 10, step: 10, scanning: 0, path: [], path_for: 0 };
  w.runScan = () => { const stops = []; for (const y of [165, 175, 185]) for (let x = 70; x <= 280; x += 10) stops.push([x, y, 4.2]); w.macro.scanning = 1; w.at = stops[0]; w.moving = false; let i = -1; const t = setInterval(() => { if (i < 0) { w.macro.scanning = 2; w.slow = true; } if (++i >= stops.length) { clearInterval(t); w.macro.scanning = 0; w.at = null; w.slow = false; w.nozSet = 'noz'; return; } w.nozSet = Math.abs(stops[i][0] - 170) < 11 && stops[i][1] === 175 ? 'flaw' : 'noz'; w.at = stops[i]; }, 350); };
  w.files = {}; w.right = 0.024; w.advance = 0.03; w.tuneT = null;
  w.runTune = (name) => {
    const l = w.files[name].split('\n'), aim = /Aim/.test(l[0]), hand = /: (Size|Fit)/.test(l[0]), pa = l.filter((x) => x.startsWith('SET_PRESSURE')).map((x) => +x.split('=')[1]).slice(0, -1), stops = [];
    let x = 0, y = 0, z = 0; for (const c of l) { const m = (k) => { const q = new RegExp(' ' + k + '(-?[\\d.]+)').exec(c); return q ? +q[1] : null; }; if (c.startsWith('G1')) { x = m('X') ?? x; y = m('Y') ?? y; z = m('Z') ?? z; } if (c === 'G4 P4000') stops.push([x, y, z]); }
    if (hand) { Object.assign(job, { state: 'printing', filename: name, total: 5, print: 5, used: 60, z: 2, excluded: [], begun: Date.now() / 1000 }); clearTimeout(w.tuneT); w.tuneT = setTimeout(() => { if (job.state === 'printing') { job.state = w.failTune ? 'error' : 'complete'; job.said = w.failTune || ''; } }, 3500); return; }
    const use = aim ? stops.filter((_, i) => [6, 7, 8, 11, 12, 13, 16, 17, 18].includes(i)) : stops;
    const cross = (dx, dy) => (u, v) => { const a = u + dx, b = v + dy; return (Math.abs(a) < 5 && Math.abs(b) < 0.4) || (Math.abs(a) < 0.4 && Math.abs(b) < 5) ? 0.8 : null; };
    const vs = (l[1] || '').slice(2).split(', ').map(Number), heat = /: Temperature/.test(l[0]), melt = /: Max vol/.test(l[0]); // right: 255 °C and 16 mm³/s
    const shots = use.map((s, i) => heat || melt ? toJpeg(scene.render(melt ? scene.patch(vs[i] > 16 ? -Math.min(1, (vs[i] - 15) / 8) : 0) : i % 2 ? scene.patch(vs[(i - 1) / 2] < 245 ? -0.8 : 0) : scene.threads(vs[i / 2] > 255 ? Math.round((vs[i / 2] - 252) / 2) : 0, i + 3), { seed: i + 1, spot: [0.5, 0.62] })) : toJpeg(scene.render(aim ? cross(s[0] - 175, s[1] - 175) : scene.paLine((pa[Math.floor(i / 2)] - w.right) / 0.05, i % 2), { seed: i + 1, spot: [0.5, 0.62] })));
    Object.assign(job, { state: 'printing', filename: name, total: 5, print: 5, used: 60, z: 2, excluded: [], begun: Date.now() / 1000 }); w.at = [100, 100, 0.2]; w.shot = null; let i = -1; clearTimeout(w.tuneT);
    const next = () => { if (job.state !== 'printing') { w.at = w.shot = null; return; } i++; if (i >= use.length) { w.at = w.shot = null; job.state = 'complete'; return; } w.moving = true; w.at = use[i].map((v, k) => v + (k < 2 ? 1.1 : 0)); setTimeout(() => { w.moving = false; w.shot = shots[i]; }, 250); w.tuneT = setTimeout(next, 3300); }; w.moving = true; w.tuneT = setTimeout(next, 2500);
  };
  const status = () => {
    const t = Date.now() / 1000, on = job.state === 'printing' && job.print > 0, a = job.print;
    return {
      webhooks: { state: job.klippy, state_message: job.msg || 'Printer is ready' },
      print_stats: { filename: job.filename, total_duration: job.total, print_duration: job.print, filament_used: job.used, state: job.state, message: job.said || '', info: { total_layer: null, current_layer: null } },
      virtual_sdcard: { progress: job.used / 3000 }, extruder: { temperature: 250 + Math.sin(t) * 0.4, target: job.state === 'standby' ? 0 : 250, power: 0.33, pressure_advance: w.advance }, heater_bed: { temperature: 110 + Math.sin(t / 3) * 0.1, target: job.state === 'standby' ? 0 : 110, power: 0.21 },
      'temperature_sensor EBB_NTC': { temperature: 58 + Math.sin(t / 9) }, 'temperature_sensor MCU': { temperature: 41 }, 'temperature_sensor SoC': { temperature: 35 }, 'temperature_host SoC': { temperature: 35 }, fan: { speed: 0.3 },
      motion_report: w.at ? { live_position: [...w.at, job.used], live_velocity: w.moving ? 90 : w.slow ? 10 : 0, live_extruder_velocity: 0 } : { live_position: [90 + 170 * (0.5 + 0.5 * Math.sin(a * 0.9)), 175 + 14 * Math.sin(a * 3), job.z, job.used], live_velocity: on ? 90 + 40 * Math.sin(a) : 0, live_extruder_velocity: on ? 3.2 + Math.sin(a) : 0 },
      gcode_move: { gcode_position: [0, 0, job.z, 0], speed_factor: 1, extrude_factor: 1, homing_origin: [0, 0, 0, 0] }, toolhead: { homed_axes: 'xyz', stalls: 0, axis_minimum: [0, 0, -5, 0], axis_maximum: [350, 350, 340, 0] }, skew_correction: { current_profile_name: '' }, configfile: { settings: { 'skew_correction lantern': { xy_skew: 0.0068416, xz_skew: 0.00094, yz_skew: -0.0023 }, 'gcode_macro print_start': { gcode: '\n{% set s = params.SOAK|default(10)|int %}\nG28\n  SKEW_PROFILE LOAD=Lantern\n' } } },
      system_stats: { sysload: 1.1, memavail: 3300000 }, mcu: { last_stats: { bytes_retransmit: 9, bytes_invalid: 0, mcu_awake: 0.01 } }, 'canbus_stats EBBCan': { rx_error: 0, tx_error: 0, tx_retries: job.retries },
      exclude_object: { objects: names.map(([name, x, y]) => ({ name, center: [x, y], polygon: [[x - 22, y - 22], [x + 22, y - 22], [x + 22, y + 22], [x - 22, y + 22]] })), excluded_objects: job.excluded, current_object: on ? names[Math.floor(a / 5) % 3][0] : null },
      display_status: { progress: 0, message: w.msg || null },
      bed_mesh: { profile_name: 'adaptive', mesh_min: [68, 150], mesh_max: [282, 200], probed_matrix: [[0.021, 0.024, 0.039, 0.051], [-0.006, -0.004, 0.011, 0.026], [-0.011, -0.006, 0.011, 0.016], [-0.009, -0.004, 0.011, 0.011]] },
      'gcode_macro _VORONCAM_SCAN': w.macro, 'gcode_macro CHANGE_FILAMENT': {}, 'gcode_macro PRINT_START': {},
    };
  };
  const stream = (req, res, pick) => {
    res.writeHead(200, { 'content-type': 'multipart/x-mixed-replace;boundary=b' }); let i = 0; w.streams++;
    const t = setInterval(() => { if (!w.camsOn) return; const l = pick(), f = l[i++ % l.length]; res.write('--b\r\nContent-Type: image/jpeg\r\nContent-Length: ' + f.length + '\r\n\r\n'); res.write(f); res.write('\r\n'); }, 200); res.on('close', () => { clearInterval(t); w.streams--; }); w.cut = w.cut || new Set(); w.cut.add(res);
  };
  w.printer = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://x'), p = u.pathname;
    if (p === '/cam1') return stream(req, res, () => pics[w.overSet]); if (p === '/cam2') return stream(req, res, () => (w.shot ? [w.shot] : pics[w.nozSet]));
    if (p.startsWith('/server/files/gcodes/') && !req.headers.range) { w.reads = (w.reads || 0) + 1; res.writeHead(200); return res.end('M83\nG1 X300 Y3 E9\n;TYPE:Outer wall\n' + [68, 153, 238].map((x) => 'G1 X' + x + ' Y170 F9000\nG1 X' + (x + 44) + ' Y170 E2\nG1 X' + (x + 44) + ' Y180 E1\nG1 X' + x + ' Y180 E2\n').join('') + '_VORONCAM_SCAN CURRENT_LAYER=2\nG1 X20 Y1 E9\n' + (w.tail || '')); }
    if (p.startsWith('/server/files/gcodes/')) { res.writeHead(206); return res.end('G1 X1\n; filament used [mm] = 3000\n; layer_height = 0.2\n; pressure_advance = ' + (w.slicerPa || 0.02) + '\n; printhost_apikey = SECRET\n; machine_start_gcode = X\n' + Array.from({ length: 12 }, (_, i) => '; setting_' + 'abcdefghijkl'[i] + ' = ' + i).join('\n') + '\n'); }
    if (p === '/printer/objects/list') return json(res, { result: { objects: Object.keys(status()) } });
    if (p === '/printer/objects/query') { const s = status(), o = {}; for (const [k, v] of u.searchParams) if (s[k]) o[k] = v ? Object.fromEntries(v.split(',').map((f) => [f, s[k][f]])) : s[k]; return json(res, { result: { status: o } }); }
    if (p === '/server/info') return json(res, { result: { klippy_state: job.klippy } }); if (p === '/printer/info') return json(res, { result: { state_message: job.msg } });
    if (p === '/server/webcams/list') return json(res, { result: { webcams: [{ name: 'Overview', enabled: true, stream_url: 'http://127.0.0.1:' + w.printer.address().port + '/cam1' }, { name: 'Nozzle', enabled: true, stream_url: 'http://127.0.0.1:' + w.printer.address().port + '/cam2' }] } });
    if (p === '/server/files/metadata') return json(res, { result: { size: 4321, layer_height: 0.2, first_layer_height: 0.2, layer_count: 20, object_height: 4, estimated_time: 240, filament_total: 3000, filament_weight_total: 7.4, filament_type: 'ASA', filament_name: 'Test ASA', slicer: 'OrcaSlicer' } });
    if (p === '/server/gcode_store') { const t0 = con[0].time; return json(res, { result: { gcode_store: con.map((l) => ({ ...l, time: (job.begun || 0) + Math.min(3.9, (l.time - t0) / 300) })).concat(w.said || []) } }); }
    if (p === '/server/files/logs/klippy.log') { res.writeHead(200); return res.end('x'.repeat(5000) + 'MCU shutdown: Timer too close\n'); }
    if (p === '/server/files/upload') { const t = (await read(req)).toString(), n = /filename="([^"]+)"/.exec(t)[1], d = /name="path"\r\n\r\n([^\r]+)/.exec(t); w.files[(d ? d[1] + '/' : '') + n] = t.slice(t.indexOf('; VoronCAM'), t.lastIndexOf('\r\n--')); return json(res, { result: { item: {} } }, 201); }
    if (req.method === 'POST') {
      const b = JSON.parse((await read(req)).toString() || '{}'); w.calls.push(p + (b.script ? ' ' + b.script : ''));
      if (p === '/printer/print/start') { if (w.files[b.filename]) w.runTune(b.filename); return json(res, { result: 'ok' }); }
      for (const q of (b.script || '').matchAll(/^SET_GCODE_VARIABLE MACRO=_VORONCAM_SCAN VARIABLE=(\w+) VALUE=(\d+)$/gm)) w.macro[q[1]] = +q[2];
      for (const q of (b.script || '').matchAll(/^SET_GCODE_VARIABLE MACRO=_VORONCAM_SCAN VARIABLE=(path|path_for) VALUE="([^"]+)"$/gm)) w.macro[q[1]] = JSON.parse(q[2]);
      if (/^SET_PRESSURE_ADVANCE/.test(b.script || '')) w.advance = +b.script.split('=')[1];
      if (p.endsWith('/pause')) job.state = 'paused'; if (p.endsWith('/resume')) job.state = 'printing'; if (p.endsWith('/cancel')) job.state = 'cancelled';
      if (/^EXCLUDE_OBJECT NAME=/.test(b.script || '')) job.excluded.push(b.script.split('=')[1]); if (b.script === 'CHANGE_FILAMENT') job.state = 'paused';
      return json(res, { result: 'ok' });
    }
    json(res, { error: { message: 'Not Found' } }, 404);
  });
  w.detector = await listen(async (req, res) => { if (req.url === '/health') return json(res, { ready: true, device: 'CPU' }); const b = await read(req); if (b[0] !== 0xff) return json(res, { error: 'no jpeg' }, 400); json(res, { detections: w.p > 0.08 ? [{ conf: w.p, box: w.box || [0.7, 0.7, 0.15, 0.12] }] : [], p: w.p, ms: 5 }); });
  w.jetson = await listen(async (req, res) => {
    if (req.url === '/v1/models') return json(res, { data: w.models.map((id) => ({ id })) });
    if (req.url === '/api/version') return w.llamacpp ? json(res, {}, 404) : json(res, { version: '0.30.0' });
    if (req.url === '/api/tags') return json(res, { models: w.models.map((name) => ({ name })) });
    if (req.url === '/api/pull') {
      const m = JSON.parse((await read(req)).toString()).model; w.pulls.push(m); res.writeHead(200, { 'content-type': 'application/x-ndjson' }); const say = (o) => res.write(JSON.stringify(o) + '\n');
      say({ status: 'pulling manifest' }); if (/^nope/.test(m)) { say({ error: 'pull model manifest: file does not exist' }); return res.end(); }
      for (let i = 1; i <= 5; i++) { const l = JSON.stringify({ status: 'pulling abc', digest: 'sha256:abc', total: 1000, completed: i * 200 }) + '\n'; res.write(l.slice(0, 20)); await new Promise((r) => setTimeout(r, 250)); res.write(l.slice(20)); }
      if (/^cut/.test(m)) return res.end(); w.models.push(m); say({ status: 'success' }); return res.end();
    }
    if (req.url === '/api/ps') return json(res, { models: w.loaded ? [{ name: 'qwen3-vl:4b-instruct', size: 100, size_vram: w.vram }] : [] });
    if (req.url === '/api/generate') { await new Promise((r) => setTimeout(r, 1200)); w.loaded = true; return json(res, { done: true }); }
    const b = JSON.parse((await read(req)).toString()), own = req.url === '/api/chat', k = own ? Object.keys(b.format.properties).includes('status') ? 'overview' : b.format.properties.adhesion ? 'layer1' : b.format.properties.flow ? 'nozzle' : 'bed' : b.response_format.json_schema.name; w.asked.push(k); w.used.add(req.url);
    if (own && k === 'layer1' && /not printing/.test(b.messages[0].content)) { // the scan: say what is really in the picture
      const g = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'mjpeg', '-i', 'pipe:0', '-vf', 'crop=iw*0.35:ih*0.25:iw*0.53:ih*0.68,format=gray', '-f', 'rawvideo', 'pipe:1'], { input: Buffer.from(b.messages[0].images[0], 'base64'), maxBuffer: 1e8 }); let n = 0; for (const v of g) if (v > 200) n++;
      return json(res, { message: { content: JSON.stringify(n > 40 ? { adhesion: 'not_sticking', blob: false, confidence: 0.9, reason: 'A loose strand' } : { adhesion: 'good', blob: false, confidence: 0.9, reason: 'Flat lines' }) }, done: true }); }
    if (!(own ? b.messages[0].images[0] : b.messages[0].content[1].image_url.url.slice(23)).startsWith('/9j/')) return json(res, { error: 'no picture' }, 400);
    if (w.visionDown) return json(res, { error: { message: 'out of memory' } }, 500);
    w.prompt = own ? b.messages[0].content : ''; w.model = b.model; const say = { content: JSON.stringify(Object.assign({ confidence: 0.9, reason: 'Pretend answer' }, w.answers[k], w.say ? w.say(k, w.prompt) : null)) }; json(res, own ? { message: say, done: true } : { choices: [{ message: say }] });
  });
  w.ha = await listen(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ha-token') return json(res, {}, 401); const b = await read(req);
    if (req.url === '/api/services') return json(res, [{ domain: 'notify', services: { mobile_app_phone: {}, persistent_notification: {} } }]);
    if (req.url.startsWith('/api/services/notify/')) w.notes.push(JSON.parse(b)); if (req.url.startsWith('/api/states/')) w.states[req.url.slice(12)] = JSON.parse(b).state; json(res, {});
  });
  // just enough WebSocket for Home Assistant's events
  const socks = []; w.ha.on('upgrade', (req, s) => {
    s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
    const send = (o) => { const d = Buffer.from(JSON.stringify(o)); s.write(Buffer.concat([Buffer.from(d.length < 126 ? [0x81, d.length] : [0x81, 126, d.length >> 8, d.length & 255]), d])); }; send({ type: 'auth_required' });
    s.on('error', () => {}); s.on('data', (d) => { let n = d[1] & 127, o = 2; if (n === 126) { n = d.readUInt16BE(2); o = 4; } const m = d.subarray(o, o + 4), t = Buffer.from(d.subarray(o + 4, o + 4 + n).map((x, i) => x ^ m[i % 4])).toString(); if (t.includes('"auth"')) send({ type: t.includes('ha-token') ? 'auth_ok' : 'auth_invalid' }); if (t.includes('subscribe_events')) w.subscribed = true; if (t.includes('"ping"')) send({ id: JSON.parse(t).id, type: 'pong' }); }); socks.push(send);
  });
  w.press = (action) => socks.forEach((f) => f({ id: 1, type: 'event', event: { data: { action } } }));
  w.url = (k) => 'http://127.0.0.1:' + w[k].address().port;
  w.stop = () => { clearInterval(tick); clearTimeout(w.tuneT); for (const k of ['printer', 'detector', 'jetson', 'ha']) { w[k].close(); w[k].closeAllConnections(); } };
  return w;
}
module.exports = { world };
