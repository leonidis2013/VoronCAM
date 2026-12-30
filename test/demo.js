/* npm run demo: VoronCAM with a pretend printer, to look around. Login: demo / demo-demo-demo */
'use strict';
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'voroncam-demo-'));
const { world } = require('./fake'), { start } = require('../server');
(async () => {
  const w = await world(); w.layerSec = 9; const app = start(Number(process.env.PORT) || 8090); await new Promise((r) => app.server.once('listening', r));
  const base = 'http://127.0.0.1:' + app.server.address().port, post = async (p, b, c) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-voroncam': '1', ...(c ? { cookie: c } : {}) }, body: JSON.stringify(b) }); if (!r.ok) throw new Error(p + ' ' + await r.text()); return r; };
  const c = (await post('/api/auth/setup', { code: app.auth._setupCode(), name: 'demo', password: 'demo-demo-demo' })).headers.get('set-cookie').split(';')[0];
  await post('/api/settings', { cfg: { printer: { url: w.url('printer') }, ai: { detectorUrl: w.url('detector'), visionUrl: w.url('jetson'), fastEvery: 5, visionEvery: 30 }, policy: { act: 'pause_after', graceMin: 3 }, cameras: { overview: { name: 'Overview', stream: w.url('printer') + '/cam1' }, nozzle: { name: 'Nozzle', stream: w.url('printer') + '/cam2' }, corners: [[0.1, 0.95], [0.9, 0.95], [0.9, 0.58], [0.1, 0.58]] } } }, c);
  const key = (await (await post('/api/auth/panel/new', { name: 'Demo panel' }, c)).json()).key;
  console.log('\nOpen ' + base + '   login: demo   password: demo-demo-demo\nPanel: ' + base + '/panel#' + key + '\n');
  if (process.env.DEMO_OUT) fs.writeFileSync(process.env.DEMO_OUT, JSON.stringify({ base, panel: base + '/panel#' + key }));
  w.start(process.env.DEMO_FAIL ? 'Cable clips_ASA_4m.gcode' : undefined);
  process.on('SIGUSR1', () => { w.p = 1.5; w.overSet = 'fail'; w.answers.overview = { status: 'failed', issue: 'spaghetti', reason: 'Loose tangled filament around the right part' }; });
  process.on('SIGUSR2', () => { w.p = 0; w.overSet = 'over'; w.answers.overview = { status: 'ok' }; w.job.used = 2990; w.job.state = 'printing'; });
})();
