/* Settings on disk. Tokens and keys are kept apart, encrypted, and never sent back to the page. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { validKey } = require('./channels');

const DEFAULTS = {
  printer: { url: '', name: 'Voron', bedX: 350, bedY: 350, runoutMacro: 'PAUSE' },
  cameras: {
    overview: { name: '', stream: '', snapshot: '', rotate: 0, flipH: false, flipV: false },
    nozzle: { name: '', stream: '', snapshot: '', rotate: 0, flipH: false, flipV: false },
    corners: null, // the bed's four corners in the main picture: front left, front right, back right, back left (0..1)
    nozzleRoi: [0.1, 0, 0.6, 0.42], // the part of the nozzle picture that should always look the same (the nozzle itself)
  },
  ai: { detectorUrl: 'http://voroncam-detector:3333', visionUrl: '', visionModel: 'qwen3-vl:4b-instruct', fastEvery: 10, visionEvery: 180, history: true, prompts: { overview: '', layer1: '', scan: '', nozzle: '', bed: '' } },
  checks: {
    failure: { on: true, alertOnly: false, sens: 1 },
    firstLayer: { on: true, alertOnly: false, sens: 1 },
    runout: { on: true, alertOnly: false, sens: 1 },
    nozzle: { on: true, alertOnly: false, sens: 1 },
    camera: { on: true, alertOnly: true, sens: 1 },
    bed: { on: true, alertOnly: true, sens: 1 },
  },
  policy: { armed: true, warn: 'alert', act: 'pause', graceMin: 3, snoozeMin: 15 },
  record: { on: true, nozzle: true, fps: 2, boost: true, crf: 27, maxGB: 100, days: 90, timelapseSec: 30 },
  notify: { publicUrl: '', haUrl: '', haService: '', haSensors: true, ntfyUrl: 'https://ntfy.sh', ntfyTopic: '', level: 'warn', finished: true },
  quality: { on: true, every: 90 },
  scan: { on: true, speed: 20, step: 15, v: 2 },
  tune: { start: 'PRINT_START BED_TEMP={bed} EXTRUDER_TEMP={temp}', end: 'PRINT_END' },
  security: { passkeyRemote: false },
  updates: { check: true },
  graphsV: 2, // 2: temperatures come with their set points
  graphs: [
    { name: 'Temperatures', live: true, prints: false, minutes: 30, min: null, max: null, size: 1, pens: [{ src: 't:extruder', color: 0, style: 'line' }, { src: 'g:extruder', color: 0, style: 'dash' }, { src: 't:heater_bed', color: 1, style: 'line' }, { src: 'g:heater_bed', color: 1, style: 'dash' }] },
    { name: 'Hotend', live: false, prints: true, minutes: 30, min: null, max: null, size: 1, pens: [{ src: 't:extruder', color: 0, style: 'line' }, { src: 'g:extruder', color: 6, style: 'dash' }] },
    { name: 'Bed', live: false, prints: true, minutes: 30, min: null, max: null, size: 1, pens: [{ src: 't:heater_bed', color: 0, style: 'line' }, { src: 'g:heater_bed', color: 6, style: 'dash' }] },
    { name: 'Flow', live: false, prints: true, minutes: 30, min: 0, max: null, size: 1, pens: [{ src: 'm:flow', color: 0, style: 'line' }] },
    { name: 'Layer', live: false, prints: true, minutes: 30, min: 0, max: null, size: 1, pens: [{ src: 'j:layer', color: 0, style: 'line' }] },
  ],
};
const SECRET_NAMES = ['moonrakerKey', 'haToken', 'ntfyToken', 'aiKey'];

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
/** Copies known settings only, and only when the type fits. */
function merge(base, extra) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  if (!isObj(extra)) return out;
  for (const k of Object.keys(base)) {
    if (!Object.prototype.hasOwnProperty.call(extra, k)) continue;
    const b = base[k], v = extra[k];
    if (isObj(b)) out[k] = merge(b, v);
    else if (b === null || Array.isArray(b)) { if (v === null || Array.isArray(v)) out[k] = v; }
    else if (typeof b === typeof v && (typeof v !== 'number' || Number.isFinite(v))) out[k] = v;
  }
  return out;
}

function writeAtomic(file, data, mode) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data, { mode: mode || 0o600 });
  fs.renameSync(tmp, file);
}
const readJson = (file, or) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return or; } };

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const httpUrl = (s) => {
  if (!s) return '';
  let u; try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : 'http://' + s); } catch (e) { throw new Error('This address is not valid: ' + s); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) throw new Error('Use a plain http or https address, without a login in it');
  return u.href.replace(/\/+$/, '');
};

/** Keeps every setting inside sane limits, whatever the page sends. */
function tidy(c) {
  c.printer.url = httpUrl(c.printer.url.trim());
  c.printer.name = c.printer.name.trim().slice(0, 40) || 'Printer';
  c.printer.bedX = clamp(c.printer.bedX, 50, 1000); c.printer.bedY = clamp(c.printer.bedY, 50, 1000);
  if (!/^[A-Z_][A-Z0-9_]{0,60}$/.test(c.printer.runoutMacro)) throw new Error('The run-out macro must be one macro name in capitals, for example PAUSE');
  for (const k of ['overview', 'nozzle']) {
    const m = c.cameras[k];
    for (const f of ['stream', 'snapshot']) { m[f] = m[f].trim(); if (/^[a-z]+:/i.test(m[f]) && !/^https?:\/\//i.test(m[f])) throw new Error('Camera addresses must start with http:// or /'); }
    if (![0, 90, 180, 270].includes(m.rotate)) m.rotate = 0;
  }
  const q = c.cameras.corners;
  if (q && !(q.length === 4 && q.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => typeof n === 'number' && n >= 0 && n <= 1)))) c.cameras.corners = null;
  const r = c.cameras.nozzleRoi;
  if (!(r && r.length === 4 && r.every((n) => typeof n === 'number' && n >= 0 && n <= 1) && r[2] >= 0.05 && r[3] >= 0.05)) c.cameras.nozzleRoi = DEFAULTS.cameras.nozzleRoi.slice();
  c.ai.detectorUrl = httpUrl(c.ai.detectorUrl.trim()); c.ai.visionUrl = httpUrl(c.ai.visionUrl.trim()).replace(/\/v1$/, '');
  c.ai.visionModel = c.ai.visionModel.trim().slice(0, 120);
  c.ai.fastEvery = clamp(Math.round(c.ai.fastEvery), 5, 120); c.ai.visionEvery = clamp(Math.round(c.ai.visionEvery), 30, 3600);
  const tpl = require('./ai').P;
  for (const k of Object.keys(c.ai.prompts)) { let t = c.ai.prompts[k].replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f]/g, ' ').trim().slice(0, 4000); if (t === tpl[k].text) t = ''; if (t && t.length < 20) throw new Error('A question for the vision AI needs at least a sentence. Leave it empty to use the built-in one.'); c.ai.prompts[k] = t; }
  c.quality.every = clamp(Math.round(c.quality.every), 30, 1800);
  c.scan.speed = clamp(Math.round(c.scan.speed), 5, 50); c.scan.step = clamp(Math.round(c.scan.step), 4, 30);
  for (const k of ['start', 'end']) { c.tune[k] = c.tune[k].trim(); if (!/^[A-Za-z_][A-Za-z0-9_]{0,60}( [A-Za-z_][A-Za-z0-9_]{0,40}=[A-Za-z0-9_.{}-]{1,40}){0,12}$/.test(c.tune[k])) throw new Error('The ' + k + ' line of a tuning test must be one macro with its values, for example ' + DEFAULTS.tune[k]); }
  for (const k of Object.keys(c.checks)) c.checks[k].sens = clamp(c.checks[k].sens, 0.5, 2);
  c.checks.camera.alertOnly = true; c.checks.bed.alertOnly = true;
  for (const k of ['warn', 'act']) if (!['off', 'alert', 'pause_after', 'pause'].includes(c.policy[k])) c.policy[k] = DEFAULTS.policy[k];
  c.policy.graceMin = clamp(c.policy.graceMin, 0.5, 60); c.policy.snoozeMin = clamp(c.policy.snoozeMin, 1, 240);
  c.record.fps = clamp(Math.round(c.record.fps), 1, 10); c.record.crf = clamp(Math.round(c.record.crf), 18, 36);
  c.record.maxGB = clamp(c.record.maxGB, 1, 100000); c.record.days = clamp(Math.round(c.record.days), 1, 3650); c.record.timelapseSec = clamp(Math.round(c.record.timelapseSec), 5, 180);
  for (const k of ['publicUrl', 'haUrl', 'ntfyUrl']) c.notify[k] = httpUrl(c.notify[k].trim());
  c.notify.haService = c.notify.haService.trim().replace(/^notify[./]/, '');
  if (c.notify.haService && !/^[a-z0-9_]{1,80}$/.test(c.notify.haService)) throw new Error('The Home Assistant notify service looks like mobile_app_my_phone');
  c.notify.ntfyTopic = c.notify.ntfyTopic.trim();
  if (c.notify.ntfyTopic && !/^[A-Za-z0-9_-]{1,64}$/.test(c.notify.ntfyTopic)) throw new Error('An ntfy topic can only have letters, digits, - and _');
  if (!['warn', 'act'].includes(c.notify.level)) c.notify.level = 'warn';
  const lim = (v) => (typeof v === 'number' && Number.isFinite(v) ? clamp(v, -1e9, 1e9) : null);
  c.graphs = (Array.isArray(c.graphs) ? c.graphs : []).filter(isObj).slice(0, 16).map((g) => ({
    name: String(g.name || 'Graph').trim().slice(0, 40) || 'Graph', live: g.live === true, prints: g.prints === true, minutes: [5, 15, 30, 60, 120].includes(g.minutes) ? g.minutes : 30,
    min: lim(g.min), max: lim(g.max), size: [1, 2, 3].includes(g.size) ? g.size : 1,
    pens: (Array.isArray(g.pens) ? g.pens : []).filter((p) => isObj(p) && validKey(p.src)).slice(0, 8).map((p) => ({ src: p.src, color: Number.isInteger(p.color) ? clamp(p.color, 0, 6) : 0, style: ['line', 'bold', 'dash'].includes(p.style) ? p.style : 'line' })),
  }));
  for (const g of c.graphs) if (g.min !== null && g.max !== null && g.min >= g.max) throw new Error('In the graph ' + g.name + ' the lowest value must be below the highest');
  return c;
}

function open(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const cfgFile = path.join(dir, 'config.json'), secFile = path.join(dir, 'secrets.json'), keyFile = path.join(dir, 'master.key');
  let key;
  if (process.env.VORONCAM_MASTER_KEY) key = crypto.scryptSync(process.env.VORONCAM_MASTER_KEY, 'voroncam', 32);
  else {
    if (!fs.existsSync(keyFile)) writeAtomic(keyFile, crypto.randomBytes(32).toString('hex'));
    key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');
  }
  const raw = readJson(cfgFile, {}); if (isObj(raw.scan) && !raw.scan.v && raw.scan.speed === 10 && raw.scan.step === 10) raw.scan = { on: raw.scan.on }; // the slow settings from before the live scan
  if (Array.isArray(raw.graphs) && !(raw.graphsV >= 2)) for (const g of raw.graphs) if (isObj(g) && Array.isArray(g.pens)) g.pens = g.pens.flatMap((p) => { const t = isObj(p) && /^t:((extruder\d*|heater_bed|heater_generic .+))$/.exec(p.src), want = t && 'g:' + t[1]; return want && !g.pens.some((q) => isObj(q) && q.src === want) ? [p, { src: want, color: p.color, style: 'dash' }] : [p]; });
  let cfg = merge(DEFAULTS, raw); cfg.graphsV = 2;
  try { cfg = tidy(cfg); } catch (e) { console.error('settings:', e.message); }
  const sec = readJson(secFile, {});

  const store = {
    dir, key,
    get cfg() { return cfg; },
    save(patch) {
      const next = tidy(merge(cfg, patch));
      writeAtomic(cfgFile, JSON.stringify(next, null, 1));
      cfg = next;
      return cfg;
    },
    secret(name) {
      const s = sec[name];
      if (!s) return '';
      try {
        const b = Buffer.from(s, 'base64');
        const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
        d.setAAD(Buffer.from(name)); d.setAuthTag(b.subarray(12, 28));
        return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
      } catch (e) { return ''; }
    },
    setSecret(name, value) {
      if (!SECRET_NAMES.includes(name)) throw new Error('Unknown key');
      if (!value) delete sec[name];
      else {
        const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
        c.setAAD(Buffer.from(name));
        const body = Buffer.concat([c.update(String(value).trim().slice(0, 4000), 'utf8'), c.final()]);
        sec[name] = Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
      }
      writeAtomic(secFile, JSON.stringify(sec));
    },
    hasSecrets: () => Object.fromEntries(SECRET_NAMES.map((n) => [n, !!sec[n]])),
    /** Short signature for links used outside a sign-in (alert buttons and pictures). */
    sign: (text) => crypto.createHmac('sha256', key).update('link:' + text).digest('base64url').slice(0, 32),
    checkSign: (text, s) => { const a = Buffer.from(store.sign(text)), b = Buffer.from(String(s || '')); return a.length === b.length && crypto.timingSafeEqual(a, b); },
  };
  return store;
}
module.exports = { open, DEFAULTS, merge, tidy, writeAtomic, readJson, clamp };
