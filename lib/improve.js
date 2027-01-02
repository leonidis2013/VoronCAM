/*
 * Learning from use:
 *  - what VoronCAM did not notice, marked by hand
 *  - marked pictures as a test for a question, or for another model
 *  - a report of one moment, ready to paste somewhere else
 */
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const image = require('./image'), Ai = require('./ai'), channels = require('./channels'), { WARN } = require('./engine');

/** What can be missed: which check should have seen it, in which camera, and which question is about it. */
const MISSES = {
  spaghetti: { text: 'Loose, tangled filament', check: 'failure', cam: 'overview', kind: 'overview' },
  came_off: { text: 'A part came off the bed', check: 'failure', cam: 'overview', kind: 'overview' },
  layer_shift: { text: 'Layers shifted', check: 'failure', cam: 'overview', kind: 'overview' },
  warping: { text: 'Corners lifting', check: 'failure', cam: 'overview', kind: 'overview' },
  adhesion: { text: 'First layer with gaps, or not sticking', check: 'firstLayer', cam: 'nozzle', kind: 'layer1' },
  runout: { text: 'No plastic coming out', check: 'runout', cam: 'nozzle', kind: 'nozzle' },
  blob: { text: 'Plastic stuck to the nozzle', check: 'nozzle', cam: 'nozzle', kind: 'nozzle' },
  bed: { text: 'Something was on the bed', check: 'bed', cam: 'overview', kind: 'bed' },
  other: { text: 'Something else', check: '', cam: 'overview', kind: '' },
};
const CHECKS = { failure: 'Failed print', firstLayer: 'First layer', runout: 'Filament', nozzle: 'Nozzle', camera: 'Cameras', bed: 'Bed clear', crash: 'Klipper stopped', range: 'Fits on the printer', ai: 'AI available', disk: 'Recording' };
const ASKS = { overview: 'Failed print', layer1: 'First layer', scan: 'First layer scan', nozzle: 'Plastic flow', bed: 'Bed clear' };
const CAMS = { overview: 'main camera', nozzle: 'nozzle camera' };

const main = (v) => (v ? v.status || v.adhesion || v.flow || v.bed || '' : '');
/** Every answer is on one of three sides. Which word it was exactly matters less than that. */
const side = (v) => (v.blob === true || /^(warning|failed|gaps|lifting|not_sticking|none|object)$/.test(main(v)) ? 'bad' : main(v) === 'unclear' ? 'unclear' : 'good');
/** What the picture shows, going by the mark: a problem or not. '' when the mark does not say. */
function truth(x) { if (x.src === 'missed') return 'bad'; const s = side(x.was); return s === 'unclear' ? '' : (s === 'bad') === (x.src === 'right') ? 'bad' : 'good'; }
const fits = (v, x) => (x.blob ? v.blob === true : (side(v) === 'bad') === (truth(x) === 'bad'));

/** No addresses and no keys: a report is meant to be shown to others. */
const scrub = (t) => String(t == null ? '' : t).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, '<address>').replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '<address>').replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}(?![\w:])/gi, '<address>').replace(/\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g, '<address>');
const clock = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), z = (n) => String(n).padStart(2, '0'); return (h ? h + ':' + z(Math.floor(s % 3600 / 60)) : Math.floor(s / 60)) + ':' + z(s % 60); };
const pct = (x) => (x == null ? 'not looked' : Math.round(x * 100) + '%');

class Oops extends Error { constructor(m, status) { super(m); this.status = status || 400; } }

function create({ store, ai, library, monitor, log, version, lines }) {
  /* ---------- what was missed ---------- */
  /** The worry of one check at a moment: its last result of the four minutes before. */
  const worry = (risks, check, t) => { let r = null; for (const x of risks) { if (x.t / 1000 > t + 1) break; if (x.check === check && x.t / 1000 > t - 240) r = x.risk; } return r; };
  async function miss(b) {
    const m = MISSES[b.what]; if (!m) throw new Oops('Choose what was missed');
    const note = String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 500); if (b.what === 'other' && !note) throw new Oops('Describe what was missed');
    const cur = monitor.cur, p = b.print ? library.get(String(b.print)) : cur && cur.print; if (!p) throw new Oops(b.print ? 'That print is not here' : 'Nothing is printing', 404);
    const live = !!(cur && cur.print === p); if ((p.missed || []).length >= 50) throw new Oops('This print already has 50 marks');
    const cam = b.cam === 'nozzle' || b.cam === 'overview' ? (b.what === 'other' ? b.cam : m.cam) : m.cam, width = cam === 'nozzle' ? 768 : 896; let t, pic, layer, z;
    if (live) {
      t = monitor.sec(); const c = monitor.ctx(); layer = c.layer; z = c.z;
      try { pic = await image.jpeg(await monitor.cams[cam].next(8000), store.cfg.cameras[cam], width); } catch (e) { throw new Oops('The ' + CAMS[cam] + ' has no picture right now', 503); }
    } else {
      t = Number(b.t); if (!Number.isFinite(t) || t < 0) throw new Oops('Choose the moment in the recording'); if (!p.ready) throw new Oops('The video is not ready yet', 409);
      pic = await monitor.still(p.id, cam, t, width); if (!pic) throw new Oops('There is no video of the ' + CAMS[cam] + ' at that moment', 404);
      for (const r of library.rows(p.id, 'readings')) { if (r[0] > t && layer != null) break; layer = r[1]; z = r[2]; }
    }
    const risks = (await monitor.replay(p.id, false)).risks, id = crypto.randomBytes(4).toString('hex'), row = { id, t: Math.round(t * 10) / 10, at: Date.now(), what: b.what, text: m.text, check: m.check, cam, kind: m.kind, note, layer: layer == null ? null : layer, z: z == null ? null : z, risk: m.check ? worry(risks, m.check, t) : null, pic: 'miss-' + id + '.jpg' };
    if (row.kind === 'layer1' && p.scan && t >= p.scan.from && (p.scan.to == null || t <= p.scan.to + 2)) row.kind = 'scan'; // the two questions are different
    if (!library.has(p.id)) throw new Oops('That print is not here', 404);
    const d = path.join(library.dirOf(p.id), 'pics'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, row.pic), pic);
    p.missed = (p.missed || []).concat(row).sort((a, c) => a.t - c.t); p.keep = true; library.save(p); // the video is what new settings are tried on
    log('marked as missed: ' + row.text); return row;
  }
  function unmiss(print, id) {
    const p = library.get(String(print)), m = p && (p.missed || []).find((x) => x.id === id); if (!m) throw new Oops('That mark is not here', 404);
    p.missed = p.missed.filter((x) => x !== m); library.save(p); const f = library.file(p.id, 'pics/' + m.pic); if (f) fs.rmSync(f, { force: true });
  }
  /** Would the settings of today have noticed it? r: a replay. Looks from 2 minutes before to 5 minutes after the mark. */
  const caught = (p, r) => (p.missed || []).filter((m) => m.check && !['bed', 'camera'].includes(m.check)).map((m) => { const l = (r.risks || []).filter((x) => x.check === m.check && x.t / 1000 >= m.t - 120 && x.t / 1000 <= m.t + 300), hit = l.find((x) => x.risk >= WARN); return { id: m.id, text: m.text, t: m.t, peak: l.length ? Math.max(...l.map((x) => x.risk)) : null, hit: hit ? hit.t / 1000 : null }; });

  /* ---------- marked pictures as a test ---------- */
  function examples(kind) {
    const out = [];
    for (const p of library.list()) {
      const ctx = (layer, z) => { const m = p.meta || {}, h = m.layer_height; const q = z != null && z !== '?' ? z : h ? Math.round(((m.first_layer_height || h) + (layer - 1) * h) * 10) / 10 : null; return layer && q != null ? { layer, layers: m.layer_count, z: q } : {}; };
      for (const m of p.missed || []) if (m.kind && (!kind || m.kind === kind) && library.file(p.id, 'pics/' + m.pic)) out.push({ print: p.id, id: m.id, at: m.at, file: 'pics/' + m.pic, kind: m.kind, layer: m.layer, ctx: ctx(m.layer, m.z), src: 'missed', what: m.text, blob: m.what === 'blob' });
      if (Object.keys(p.marks || {}).length) for (const r of monitor.looks(p.id)) if (r.mark && r.pic && r.v && (!kind || r.kind === kind) && library.file(p.id, 'looks/' + r.pic)) out.push({ print: p.id, id: r.id, at: r.at, file: 'looks/' + r.pic, kind: r.kind, layer: r.layer, ctx: ctx(r.layer), src: r.mark, was: r.v });
    }
    return out.filter(truth).sort((a, b) => (b.at || 0) - (a.at || 0));
  }
  const MAX = 40;
  /** At most 40, half of them problems when there are enough of both. */
  function choose(all) { const bad = all.filter((x) => truth(x) === 'bad'), good = all.filter((x) => truth(x) === 'good'), b = Math.min(bad.length, Math.max(MAX / 2, MAX - good.length)); return bad.slice(0, b).concat(good.slice(0, MAX - b)); }
  const count = () => { const o = {}; for (const k of Object.keys(Ai.P)) o[k] = { bad: 0, good: 0 }; for (const x of examples()) o[x.kind][truth(x)]++; return o; };

  const jobFile = path.join(store.dir, 'question-score.json'), cacheFile = path.join(store.dir, 'score-cache.json'), read = (f, or) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return or; } }, write = (f, o) => { try { fs.writeFileSync(f + '.tmp', JSON.stringify(o), { mode: 0o600 }); fs.renameSync(f + '.tmp', f); } catch (e) { log(e.message); } };
  let job = read(jobFile, null), cache = new Map(read(cacheFile, [])); if (job && job.running) { job.running = false; job.error = 'VoronCAM was restarted'; }
  const tally = (rows, k) => { const t = { bad: [0, 0], good: [0, 0], failed: 0, ms: 0 }; let n = 0; for (const r of rows) { const a = r[k]; if (!a) continue; if (!a.v) { t.failed++; continue; } const g = t[r.truth]; g[1]++; if (a.fits) g[0]++; t.ms += a.ms; n++; } t.ms = n ? Math.round(t.ms / n) : 0; return t; };
  const view = () => (job ? Object.assign({}, job, { old: tally(job.rows, 'old'), new: job.changed ? tally(job.rows, 'new') : null }) : {});
  /** Shows the marked pictures to the AI with the saved question and with the one being written. */
  function score(b, busy) {
    const kind = String(b.kind); if (!Object.prototype.hasOwnProperty.call(Ai.P, kind)) throw new Oops('Unknown question'); if (!ai.hasVision) throw new Oops('Enter the address of the AI server first');
    if ((job && job.running) || busy) throw new Oops('Another comparison is still running', 409); if (monitor.cur) throw new Oops('Wait until the print is done. The checks need the AI server now.', 409);
    const same = (t) => { t = String(t || '').replace(/\r/g, '').trim().slice(0, 4000); return t === Ai.P[kind].text ? '' : t; }, now = same(store.cfg.ai.prompts[kind]), next = same(b.text); if (next && next.length < 20) throw new Oops('A question needs at least a sentence');
    const pick = choose(examples(kind)); if (pick.length < 3) throw new Oops('Mark at least 3 pictures for this question first. There ' + (pick.length === 1 ? 'is 1' : 'are ' + pick.length) + ' now.');
    const model = store.cfg.ai.visionModel, changed = now !== next, list = [['old', now]].concat(changed ? [['new', next]] : []);
    const j = job = { running: true, at: Date.now(), kind, model, changed, text: next, done: 0, total: pick.length * list.length, stage: 'Loading the model', error: '', rows: pick.map((x) => ({ print: x.print, file: x.file, layer: x.layer, src: x.src, what: x.what || '', was: x.was || null, truth: truth(x) })) };
    (async () => {
      const key = (x, q) => crypto.createHash('sha1').update([model, x.print, x.id, q ? 'own' : '', Ai.words(kind, q, x.ctx)].join('\n')).digest('base64url'); let warm = false;
      for (const [k, x] of pick.entries()) for (const [col, q] of list) {
        if (j.stop) throw new Error('Stopped'); if (monitor.cur) throw new Error('Stopped, because a print started');
        const h = key(x, q), f = library.file(x.print, x.file); let a = cache.get(h);
        if (!f) a = { error: 'The picture is gone' }; else if (!a) {
          if (!warm) { warm = true; try { await ai.warm(model); } catch (e) { /* the first answer is then slower */ } if (j.stop) throw new Error('Stopped'); if (monitor.cur) throw new Error('Stopped, because a print started'); }
          j.stage = 'Looking at the pictures';
          try { const { ms, model: _, ...v } = await ai.ask(kind, fs.readFileSync(f), Object.assign({}, x.ctx, { model, prompt: q, patience: 120e3, quiet: true }), { urgent: 1, maxAge: 300e3 }); void _; a = { ms, v }; cache.set(h, a); while (cache.size > 800) cache.delete(cache.keys().next().value); } catch (e) { a = { error: e.message }; }
        }
        j.rows[k][col] = a.v ? { ms: a.ms, v: a.v, fits: fits(a.v, x) } : a; j.done++;
      }
      if (j.stop) throw new Error('Stopped');
    })().catch((e) => { j.error = e.message; }).finally(() => { j.running = false; delete j.stop; write(jobFile, j); write(cacheFile, [...cache]); });
    return view();
  }

  /* ---------- a report ---------- */
  const cell = (s) => scrub(s).replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  const said = (v) => (v ? main(v).replace(/_/g, ' ') + (v.issue && v.issue !== 'none' ? ' (' + v.issue.replace(/_/g, ' ') + ')' : '') + (v.blob ? ', blob on the nozzle' : '') + ', ' + Math.round((v.confidence || 0) * 100) + '% sure' : '');
  const verdict = (v) => ({ right: 'marked right', wrong: 'marked wrong' }[v] || 'not marked');
  function settings() {
    const c = store.cfg, L = ['- Vision model: ' + cell(c.ai.visionModel) + ', routine look every ' + c.ai.visionEvery + ' s', '- Detector: every ' + c.ai.fastEvery + ' s', '- May control the printer: ' + (c.policy.armed ? 'yes' : 'no') + '. Looks wrong: ' + c.policy.warn + '. Really wrong: ' + c.policy.act + (c.policy.act === 'pause_after' ? ' (' + c.policy.graceMin + ' min)' : ''), '- Recording: ' + (c.record.on ? c.record.fps + ' pictures a second' + (c.record.boost ? ', more when it matters' : '') : 'off')];
    for (const [k, x] of Object.entries(c.checks)) L.push('- ' + CHECKS[k] + ': ' + (x.on ? 'on' + (['camera', 'bed'].includes(k) ? '' : ', sensitivity ' + x.sens) + (x.alertOnly ? ', alerts only' : '') : 'off'));
    const own = Object.keys(c.ai.prompts).filter((k) => c.ai.prompts[k]); L.push('- Own questions: ' + (own.length ? own.map((k) => ASKS[k]).join(', ') : 'none')); return L;
  }
  async function report(b) {
    const L = ['# VoronCAM report', '', '- Version: ' + version], pics = [];
    if (!b.print) { // about the app itself
      const st = ai.status, s = (x) => (x.ok === null ? 'not used yet' : x.ok ? 'working' : 'problem: ' + cell(x.error));
      L.push('- Written: ' + new Date().toISOString(), '- Printing now: ' + (monitor.cur ? 'yes' : 'no'), '- Detector: ' + s(st.detector), '- Vision AI: ' + (ai.hasVision ? s(st.vision) : 'not set up'), '- Prints kept: ' + library.list().length, '', '## What is wrong', '', '{said}', '', '## Settings', '', ...settings(), '', '## App log, newest last', '', '```', ...lines.slice(-60).filter((l) => !/setup code/i.test(l.m)).map((l) => new Date(l.t).toISOString().slice(0, 19) + ' ' + scrub(l.m).replace(/```/g, "'''")), '```');
      return { text: L.join('\n'), pics };
    }
    const p = library.get(String(b.print)); if (!p) throw new Oops('That print is not here', 404);
    const looks = monitor.looks(p.id), al = b.alert && p.alerts.find((x) => x.id === b.alert), lk = b.look && looks.find((x) => x.id === b.look), ms = b.missed && (p.missed || []).find((x) => x.id === b.missed), o = al || lk || ms; if ((b.alert || b.look || b.missed) && !o) throw new Oops('That is not here any more', 404);
    const t = o ? o.t || 0 : Math.max(0, Number(b.t) || 0), M = p.meta || {}, rd = library.rows(p.id, 'readings').concat(monitor.cur && monitor.cur.print === p ? monitor.cur.tele : []), at = rd.reduce((a, r) => (r[0] <= t ? r : a), rd[0] || null);
    L.push('- Print: ' + cell(p.file) + (p.filament || p.material ? ', ' + cell(p.filament || p.material) : ''), '- Result: ' + (p.ended ? cell(p.status) : 'still printing') + (p.cause ? '. Problem: ' + cell(p.cause) : ''), '- Moment: ' + clock(t) + ' into the recording' + (at ? ', layer ' + at[1] + (M.layer_count ? ' of ' + M.layer_count : '') + ', ' + at[2] + ' mm high' : ''));
    if (p.note) L.push('- Notes on this print: ' + cell(p.note));
    L.push('', '## What is wrong', '', '{said}', '', '## What VoronCAM said', '');
    let kind = lk ? lk.kind : ms ? ms.kind : al ? { failure: 'overview', firstLayer: p.scan && t >= p.scan.from ? 'scan' : 'layer1', runout: 'nozzle', nozzle: 'nozzle', bed: 'bed' }[al.check] || '' : '', cam = o && o.cam;
    if (al) L.push('Alert "' + cell(al.title) + '": ' + cell(al.text), '', '- Check: ' + CHECKS[al.check] + ', level ' + (al.level === 2 ? 'act' : 'warn') + ', peak worry ' + pct(al.peak), '- What it did: ' + cell(al.does || 'alert') + '. State: ' + cell(al.status), '- ' + (al.verdict === 'wrong' ? 'Marked as a false alarm' : verdict(al.verdict).replace(/^m/, 'M').replace(/^n/, 'N')));
    else if (lk) L.push('- Question: ' + ASKS[lk.kind] + ' (' + CAMS[lk.cam] + ')', '- Answer: ' + (lk.v ? said(lk.v) + '. ' + cell(lk.v.reason) : 'none. ' + cell(lk.error)), '- Model: ' + cell(lk.model) + (lk.ms ? ', ' + (lk.ms / 1000).toFixed(1) + ' s' : ''), '- ' + verdict(lk.mark).replace(/^m/, 'M').replace(/^n/, 'N'));
    else if (ms) L.push('Nothing, or too late. Marked as missed: **' + ms.text + '**' + (ms.note ? ' (' + cell(ms.note) + ')' : ''), ...(ms.check ? ['', '- Worry of the check "' + CHECKS[ms.check] + '" at that moment: ' + pct(ms.risk) + '. It warns at 38% and acts at 78%.'] : []));
    else L.push('This is about a moment in the recording, not about one alert or answer.');
    const rp = await monitor.replay(p.id, false), near = looks.filter((x) => x.t != null && Math.abs(x.t - t) <= 600).sort((x, y) => Math.abs(x.t - t) - Math.abs(y.t - t)).slice(0, 12).sort((x, y) => x.t - y.t);
    L.push('', '## How worried the checks were', '', ...['failure', 'firstLayer', 'runout', 'nozzle'].map((k) => '- ' + CHECKS[k] + ': ' + pct(worry(rp.risks, k, t))), '', 'Worked out with today\'s settings. It warns at 38% and acts at 78%.');
    const fast = library.rows(p.id, 'checks').filter((r) => r.k === 'fast' && Math.abs(r.t - t) <= 120).sort((x, y) => Math.abs(x.t - t) - Math.abs(y.t - t)).slice(0, 16).sort((x, y) => x.t - y.t).map((r) => clock(r.t) + ' ' + (r.p || 0).toFixed(2)); if (fast.length) L.push('', 'Detector scores around it: ' + fast.join(', '));
    if (near.length) L.push('', '## AI answers around it', '', '| Time | Question | Answer | Reason | Took | Mark |', '|---|---|---|---|---|---|', ...near.map((x) => '| ' + [clock(x.t) + (x === lk ? ' (this one)' : ''), ASKS[x.kind], x.v ? said(x.v) : 'no answer: ' + cell(x.error), x.v ? cell(x.v.reason) : '', x.ms ? (x.ms / 1000).toFixed(1) + ' s' : '', x.mark || ''].join(' | ') + ' |'));
    const C = { 't:extruder': ['Hotend', '°C'], 't:heater_bed': ['Bed', '°C'], 'm:speed': ['Speed', 'mm/s'], 'm:flow': ['Flow', 'mm³/s'] }, ser = channels.series(Object.keys(C), rd, [], 1e6), val = Object.entries(C).map(([k, [n, u]]) => { const q = (ser[k] || []).reduce((a, r) => (r[0] <= t + 1 ? r : a), null); return q && Math.abs(q[0] - t) < 60 ? '- ' + n + ': ' + Math.round(q[1] * 10) / 10 + ' ' + u : ''; }).filter(Boolean); if (val.length) L.push('', '## Readings', '', ...val);
    const ev = p.events.filter((e) => Math.abs(e.t - t) <= 600).sort((x, y) => Math.abs(x.t - t) - Math.abs(y.t - t)).slice(0, 25).sort((x, y) => x.t - y.t); if (ev.length) L.push('', '## What happened around it', '', ...ev.map((e) => '- ' + clock(e.t) + ' ' + cell(e.text) + (e.detail ? '. ' + cell(e.detail) : '')));
    L.push('', '## Settings now', '', ...settings());
    if (kind) { const own = store.cfg.ai.prompts[kind]; L.push('', '## The question the AI gets now: ' + ASKS[kind] + (own ? ' (own)' : ' (built in)'), '', '```', scrub(own || Ai.P[kind].text).replace(/```/g, "'''"), '```'); }
    const add = (name, label, buf) => { pics.push({ name, label, data: 'data:image/jpeg;base64,' + buf.toString('base64') }); }, f = o && o.pic && library.file(p.id, (lk ? 'looks/' : 'pics/') + o.pic);
    if (f) add('picture.jpg', al ? 'The picture of the alert' : ms ? 'The moment it was missed' : 'What the AI looked at', fs.readFileSync(f));
    if (p.ready) for (const c of ['overview', 'nozzle']) { if (f && ms && c === cam) continue; const s = await monitor.still(p.id, c, t, 1280); if (s) add(c === 'overview' ? 'main-camera.jpg' : 'nozzle-camera.jpg', 'The ' + CAMS[c] + ' at ' + clock(t), s); }
    if (pics.length) L.push('', '## Pictures', '', ...pics.map((x) => '- `' + x.name + '`: ' + x.label));
    return { text: L.join('\n'), pics };
  }
  return { MISSES, miss, unmiss, caught, examples, count, score, view, get scoring() { return !!(job && job.running); }, stopScore() { if (job && job.running) job.stop = true; }, report };
}
module.exports = { create, MISSES, side, truth, fits, scrub, Oops };
