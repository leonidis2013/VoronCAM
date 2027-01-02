/*
 * The two pairs of eyes:
 *  - the detector (ml/): fast, only knows spaghetti-like failures, looks every few seconds
 *  - a vision language model on the Jetson (Ollama or llama.cpp, both speak the OpenAI format):
 *    slower, can answer questions about a picture
 */
'use strict';
const fs = require('fs');
const path = require('path');
const P = {
  overview: {
    text: 'This is a photo from a fixed camera inside a 3D printer that is printing right now{where}. Judge only the printed object on the bed. The toolhead, cables, belts, wiper brush, purge line, reflections in the window and things outside the printer are normal.\n' +
      'status: "failed" if there is loose tangled filament (spaghetti), the object came off the bed, or layers are clearly shifted. "warning" if corners lift, there is heavy stringing, or something looks like it is starting to go wrong. "ok" if the print looks normal or you cannot see a problem.\n' +
      'If you are not sure, say "ok" with low confidence. reason: one short sentence about what you see.',
    schema: { status: ['ok', 'warning', 'failed'], issue: ['none', 'spaghetti', 'came_off_bed', 'layer_shift', 'warping', 'stringing', 'other'] },
  },
  layer1: {
    text: 'This is a close-up from a camera on the toolhead of a 3D printer, looking at the nozzle while it prints the FIRST layer on the bed. Some blur is normal.\n' +
      'Judge the plastic lines on the bed around and behind the nozzle tip.\n' +
      'adhesion: "good" if lines lie flat and touch each other or the bed. "gaps" if there are clear gaps between lines that should touch. "lifting" if lines or corners curl up. "not_sticking" if plastic is dragged along, balled up or loose. "unclear" if no printed lines can be judged.\n' +
      'blob: true only if a lump of plastic is stuck to the nozzle. reason: one short sentence.',
    schema: { adhesion: ['good', 'gaps', 'lifting', 'not_sticking', 'unclear'], blob: 'boolean' },
  },
  scan: {
    text: 'This is a close-up from a camera on the toolhead of a 3D printer. The nozzle is a few millimeters above a finished FIRST layer and is not printing. Some blur is normal.\n' +
      'Judge the printed plastic lines on the bed below the nozzle, not the nozzle itself or a string hanging from it. Empty bed next to a part, and corners, edges and crossings of parts, are normal.\n' +
      'adhesion: "good" if lines lie flat and touch each other. "gaps" if there are clear gaps between lines that should touch. "lifting" if lines or corners curl up from the bed. "not_sticking" if plastic is balled up, torn or loose. "unclear" if no printed lines can be judged.\n' +
      'blob: true only if a lump of plastic is stuck to the nozzle. reason: one short sentence.',
    schema: { adhesion: ['good', 'gaps', 'lifting', 'not_sticking', 'unclear'], blob: 'boolean' },
  },
  nozzle: {
    text: 'This is a close-up from a camera on the toolhead of a 3D printer, looking at the nozzle. The printer is feeding filament right now.\n' +
      'flow: "flowing" if you can see plastic between the nozzle tip and the print, or a freshly printed line at the tip. "none" if the tip is clearly moving over the print with nothing coming out. "unclear" if you cannot tell.\n' +
      'blob: true only if a lump of plastic is stuck to the nozzle. reason: one short sentence.',
    schema: { flow: ['flowing', 'none', 'unclear'], blob: 'boolean' },
  },
  bed: {
    text: 'This is a photo from a fixed camera inside a 3D printer that is not printing. Look only at the flat print bed.\n' +
      'bed: "clear" if the bed is empty (thin leftover lines or marks are fine), "object" if a printed part, tool or other thing is lying on it, "unclear" if you cannot see the bed. reason: one short sentence that names what is there.',
    schema: { bed: ['clear', 'object', 'unclear'] },
  },
};

/** {where} becomes the layer and height, so the model knows what to expect. */
function words(kind, own, c) {
  c = c || {}; const where = c.layer ? ' (layer ' + c.layer + (c.layers ? ' of ' + c.layers : '') + ', about ' + c.z + ' mm tall)' : '';
  return ((own || '').trim() || P[kind].text).replace(/\{where\}/g, where).replace(/\{layer\}/g, c.layer || '?').replace(/\{layers\}/g, c.layers || '?').replace(/\{height\}/g, c.z == null ? '?' : c.z);
}
/** The words an answer may use. Added to every question, so an edited prompt cannot break the checks. */
const allowed = (kind) => Object.entries(P[kind].schema).map(([k, v]) => k + ': ' + (v === 'boolean' ? 'true or false' : v.join(', '))).join('\n');
function schemaOf(p) {
  const props = {};
  for (const [k, v] of Object.entries(p.schema)) props[k] = v === 'boolean' ? { type: 'boolean' } : { type: 'string', enum: v };
  props.confidence = { type: 'number', minimum: 0, maximum: 1 };
  props.reason = { type: 'string', maxLength: 200 };
  return { type: 'object', properties: props, required: Object.keys(props), additionalProperties: false };
}
/** Accepts only answers that use the words asked for. */
function parse(kind, text) {
  const m = /\{[\s\S]*\}/.exec(String(text || '').replace(/<think>[\s\S]*?<\/think>/g, ''));
  if (!m) throw new Error('The vision model did not answer in the right form');
  let j; try { j = JSON.parse(m[0]); } catch (e) { throw new Error('The vision model did not answer in the right form'); }
  const out = {};
  for (const [k, v] of Object.entries(P[kind].schema)) {
    if (v === 'boolean') out[k] = j[k] === true;
    else if (v.includes(j[k])) out[k] = j[k];
    else throw new Error('The vision model gave an unknown answer for ' + k);
  }
  let c = Number(j.confidence); if (!Number.isFinite(c)) c = 0.5; if (c > 1) c = c / 100;
  out.confidence = Math.max(0, Math.min(1, c));
  out.reason = String(j.reason || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return out;
}

function create(store, log = () => {}) {
  // a short memory for the conversation is plenty here, and leaves room on the Jetson
  const KEEP = '30m', CTX = { num_ctx: 4096 }; let kindOf = { url: '', at: 0, oll: false };
  async function isOllama(again) {
    const url = store.cfg.ai.visionUrl; if (!again && kindOf.url === url && Date.now() - kindOf.at < 600e3) return kindOf.oll;
    const v = await fetch(url + '/api/version', { headers: headers(), signal: AbortSignal.timeout(6000) });
    kindOf = { url, at: Date.now(), oll: v.ok && !!(await v.json().catch(() => ({}))).version }; return kindOf.oll;
  }
  /** What is in the Jetson's memory now, and how much of our model runs on the GPU. */
  async function memory() {
    if (!(await isOllama())) return null;
    const r = await fetch(store.cfg.ai.visionUrl + '/api/ps', { headers: headers(), signal: AbortSignal.timeout(6000) }), l = ((await r.json()).models || []), want = full(store.cfg.ai.visionModel).toLowerCase();
    const m = l.find((x) => full(String(x.name || x.model)).toLowerCase() === want);
    if (m && m.size) st.vision.gpu = Math.round(Math.min(1, (m.size_vram || 0) / m.size) * 100);
    return { loaded: !!m, gpu: m ? st.vision.gpu : null, others: l.filter((x) => x !== m).map((x) => String(x.name || x.model)) };
  }
  /** Loads the model before it is needed, because the first answer after that is much quicker. */
  async function warm(other) {
    const model = other || store.cfg.ai.visionModel;
    if ((pull && pull.active) || !(await isOllama())) return;
    if (!other && (await memory()).loaded) return;
    await fetch(store.cfg.ai.visionUrl + '/api/generate', { method: 'POST', headers: headers(), body: JSON.stringify({ model, stream: false, keep_alive: KEEP, options: CTX }), signal: AbortSignal.timeout(240000) });
    await memory();
  }
  const st = { detector: { ok: null, error: '', ms: 0, at: 0 }, vision: { ok: null, error: '', ms: 0, at: 0 } };
  const mark = (w, t0, e) => { st[w] = { ok: !e, error: e ? e.message : '', ms: e ? st[w].ms : Date.now() - t0, at: Date.now() }; };
  const human = (e, who) => {
    const c = (e.cause && e.cause.code) || '';
    if (e.name === 'TimeoutError') return new Error(who + ' took too long to answer');
    if (/ECONN|EHOST|ENET|ENOTFOUND|EAI/.test(c)) return new Error(who + ' cannot be reached');
    return e;
  };
  /*
   * The last exchanges with the vision AI word for word, and when it dropped off and came back.
   * Problems have their own list, so a hundred good answers cannot push them out.
   */
  const KEPT = { good: 15, bad: 15, link: 40 }, bookFile = path.join(store.dir, 'ai-log.json'); let book = { good: [], bad: [], link: [] }, saving = null, misses = 0;
  try { const b = JSON.parse(fs.readFileSync(bookFile, 'utf8')); for (const k of Object.keys(KEPT)) if (Array.isArray(b[k])) book[k] = b[k].slice(0, KEPT[k]); } catch (e) { /* nothing yet */ }
  const flush = () => { clearTimeout(saving); saving = null; try { fs.writeFileSync(bookFile + '.tmp', JSON.stringify(book)); fs.renameSync(bookFile + '.tmp', bookFile); } catch (e) { log('AI log: ' + e.message); } };
  const put = (k, row) => { book[k].unshift(row); book[k].length = Math.min(book[k].length, KEPT[k]); if (!saving) { saving = setTimeout(flush, 3000); saving.unref(); } };
  /** Notes a change only: reachable or not, and why. One missed check is not a change yet. */
  function link(ok, why) {
    misses = ok ? 0 : misses + 1; const was = book.link[0], where = store.cfg.ai.visionUrl; if (was && was.ok === ok && was.where === where) return; if (!ok && misses < 2) return;
    put('link', { at: Date.now(), ok, where, why: why || '' }); log('the vision AI ' + (ok ? 'answers' : 'does not answer: ' + why));
  }
  async function ping() {
    if (!store.cfg.ai.visionUrl) return;
    try { const r = await fetch(store.cfg.ai.visionUrl + '/v1/models', { headers: headers(), signal: AbortSignal.timeout(8000) }); await r.arrayBuffer(); link(r.ok, r.ok ? '' : 'It answered ' + r.status); } catch (e) { const c = (e.cause && e.cause.code) || ''; link(false, e.name === 'TimeoutError' ? 'No answer within 8 seconds' : c === 'ECONNREFUSED' ? 'The AI server is on, but Ollama is not running or not listening (connection refused)' : /EHOST|ENET/.test(c) ? 'The AI server is off or not on the network (' + c + ')' : human(e, 'The AI server').message + (c ? ' (' + c + ')' : '')); }
  }
  const pinger = setInterval(() => { ping().catch(() => {}); }, 60e3); pinger.unref();
  const headers = () => { const k = store.secret('aiKey'); return Object.assign({ 'content-type': 'application/json' }, k ? { authorization: 'Bearer ' + k } : {}); };

  async function detect(jpeg) {
    const t0 = Date.now();
    try {
      const r = await fetch(store.cfg.ai.detectorUrl + '/detect', { method: 'POST', body: jpeg, headers: { 'content-type': 'image/jpeg' }, signal: AbortSignal.timeout(20000) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || 'The detector answered ' + r.status);
      mark('detector', t0); return j;
    } catch (e) { const h = human(e, 'The detector'); mark('detector', t0, h); throw h; }
  }
  async function look(kind, jpeg, ctx) {
    const t0 = Date.now(), p = P[kind], a = store.cfg.ai, own = ctx && ctx.prompt != null ? ctx.prompt : a.prompts[kind], model = (ctx && ctx.model) || a.visionModel;
    if (pull && pull.active) throw new Error(pullText());
    const talk = { at: t0, kind, model, kb: Math.round(jpeg.length / 1024) };
    try {
      const oll = await isOllama();
      const say = words(kind, own, ctx) + (own ? '\nUse only these answers:\n' + allowed(kind) : '') + '\nAnswer with JSON only.', pic = jpeg.toString('base64'), wait = AbortSignal.timeout((ctx && ctx.patience) || 90000); talk.ask = say;
      const r = oll ? await fetch(a.visionUrl + '/api/chat', { method: 'POST', headers: headers(), signal: wait, body: JSON.stringify({ model, stream: false, keep_alive: KEEP, format: schemaOf(p), options: Object.assign({ temperature: 0, num_predict: 220 }, CTX), messages: [{ role: 'user', content: say, images: [pic] }] }) })
        : await fetch(a.visionUrl + '/v1/chat/completions', { method: 'POST', headers: headers(), signal: wait,
        body: JSON.stringify({ model, temperature: 0, max_tokens: 220, stream: false,
          messages: [{ role: 'user', content: [{ type: 'text', text: say }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + pic } }] }],
          response_format: { type: 'json_schema', json_schema: { name: kind, strict: true, schema: schemaOf(p) } } }) });
      const raw = await r.text(); let j = {}; try { j = JSON.parse(raw); } catch (e) { /* kept as it came */ }
      talk.reply = String((oll ? j.message && j.message.content : j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || raw).slice(0, 4000); talk.status = r.status;
      if (oll) { const s = (n) => Math.round((n || 0) / 1e6); talk.time = { load: s(j.load_duration), read: s(j.prompt_eval_duration), write: s(j.eval_duration) }; talk.words = [j.prompt_eval_count || 0, j.eval_count || 0]; talk.end = String(j.done_reason || '').slice(0, 20); }
      if (!r.ok) {
        const why = String((j.error && (j.error.message || j.error)) || 'The vision model answered ' + r.status);
        if (r.status === 404 || /not found/i.test(why)) { ensure().catch(() => {}); }
        throw new Error(why);
      }
      const v = parse(kind, oll ? j.message && j.message.content : j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
      const gpu = st.vision.gpu; mark('vision', t0); st.vision.gpu = gpu; if (oll) memory().catch(() => {}); v.ms = Date.now() - t0; v.model = model; if (!(ctx && ctx.quiet)) put('good', Object.assign(talk, { ms: v.ms })); link(true); return v;
    } catch (e) { const h = human(e, 'The vision model'); if (!(ctx && ctx.model)) mark('vision', t0, h); h.ms = Date.now() - t0; h.model = model; put('bad', Object.assign(talk, { ms: h.ms, error: h.message })); throw h; }
  }
  async function models() {
    try {
      const r = await fetch(store.cfg.ai.visionUrl + '/v1/models', { headers: headers(), signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error('It answered ' + r.status);
      return ((await r.json()).data || []).map((m) => String(m.id)).slice(0, 100);
    } catch (e) { throw human(e, 'The AI server'); }
  }
  async function detectorHealth() {
    try { const j = await (await fetch(store.cfg.ai.detectorUrl + '/health', { signal: AbortSignal.timeout(5000) })).json(); if (!j.ready) st.detector = { ok: false, error: j.error || j.status, ms: 0, at: Date.now() }; else if (!st.detector.ok) st.detector = { ok: true, error: '', ms: 0, at: Date.now() }; return j; } catch (e) { const h = human(e, 'The detector'); st.detector = { ok: false, error: h.message, ms: 0, at: Date.now() }; throw h; }
  }

  /*
   * Ollama can fetch a model by itself, so the chosen one is downloaded when it is missing.
   * llama.cpp has its model built into how it was started, so there is nothing to do there.
   */
  let pull = null, checking = null;
  const full = (m) => (m.split('/').pop().includes(':') ? m : m + ':latest');
  const pullText = () => 'The vision model is downloading' + (pull.percent ? ' (' + pull.percent + '%)' : '');
  function ensure(now) {
    if (checking) return checking;
    checking = check(now).finally(() => { checking = null; });
    return checking;
  }
  async function check(now) {
    const { visionUrl: url, visionModel: model } = store.cfg.ai;
    if (pull && pull.active) { if (pull.url === url && pull.model === model) return pull; pull.stop.abort(); }
    if (!url || !model) { pull = null; return null; }
    if (!now && pull && pull.error && pull.url === url && pull.model === model && Date.now() - pull.at < 300e3) return pull; // not again and again
    let have;
    try {
      if (!(await isOllama(now))) { pull = null; return null; }
      const r = await fetch(url + '/api/tags', { headers: headers(), signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error('It answered ' + r.status);
      have = ((await r.json()).models || []).map((m) => String(m.name || m.model));
    } catch (e) { throw human(e, 'The AI server'); }
    if (have.some((m) => full(m).toLowerCase() === full(model).toLowerCase())) { pull = null; return null; }
    pull = { url, model, active: true, percent: 0, text: 'Starting', error: '', at: Date.now(), stop: new AbortController() };
    log('downloading ' + model + ' to the AI server');
    fetchModel(pull);
    return pull;
  }
  async function fetchModel(p) {
    let last = Date.now(); const watch = setInterval(() => { if (Date.now() - last > 180e3) p.stop.abort(new Error('The download stopped')); }, 5000);
    try {
      const r = await fetch(p.url + '/api/pull', { method: 'POST', headers: headers(), body: JSON.stringify({ model: p.model, stream: true }), signal: p.stop.signal });
      if (!r.ok) throw new Error(((await r.json().catch(() => ({}))).error) || 'Ollama answered ' + r.status);
      const parts = new Map(), dec = new TextDecoder(); let rest = '', done = false;
      const line = (l) => {
        if (!l.trim()) return; const j = JSON.parse(l);
        if (j.error) throw new Error(j.error);
        if (j.digest && j.total) parts.set(j.digest, [j.completed || 0, j.total]);
        const t = [...parts.values()].reduce((a, x) => [a[0] + x[0], a[1] + x[1]], [0, 0]);
        if (t[1]) { p.percent = Math.max(p.percent, Math.min(99, Math.floor(t[0] / t[1] * 100))); p.bytes = t; }
        p.text = String(j.status || '').slice(0, 80); if (j.status === 'success') done = true;
      };
      for await (const c of r.body) { last = Date.now(); rest += dec.decode(c, { stream: true }); const l = rest.split('\n'); rest = l.pop(); l.forEach(line); }
      line(rest);
      if (!done) throw new Error('The download was cut off');
      p.active = false; p.percent = 100; if (pull === p) { pull = null; st.vision = { ok: true, error: '', ms: 0, at: Date.now() }; }
      log(p.model + ' is ready on the AI server');
    } catch (e) {
      p.active = false; p.at = Date.now();
      if (pull !== p) return; // another model was chosen
      const m = human(p.stop.signal.reason instanceof Error && e.name !== 'Error' ? p.stop.signal.reason : e, 'The AI server').message;
      p.error = /manifest|not exist|not found/i.test(m) ? 'Ollama has no model called ' + p.model : 'Could not download ' + p.model + ': ' + m;
      st.vision = { ok: false, error: p.error, ms: 0, at: Date.now() }; log(p.error);
    } finally { clearInterval(watch); }
  }
  const pullView = () => (pull ? { model: pull.model, active: pull.active, percent: pull.percent, text: pull.text, error: pull.error, bytes: pull.bytes || null } : null);

  /* one question at a time for the Jetson; urgent ones first, stale ones dropped */
  const queue = []; let working = false;
  function ask(kind, jpeg, ctx, { urgent = 0, maxAge = 45000 } = {}) {
    if (!store.cfg.ai.visionUrl) return Promise.reject(new Error('No vision model is set up'));
    return new Promise((ok, no) => {
      const same = queue.findIndex((q) => q.kind === kind && !q.urgent);
      if (same >= 0) queue.splice(same, 1)[0].no(new Error('skipped'));
      queue.push({ kind, jpeg, ctx, urgent, until: Date.now() + maxAge, ok, no });
      queue.sort((a, b) => b.urgent - a.urgent);
      work();
    });
  }
  async function work() {
    if (working) return; working = true;
    while (queue.length) {
      const q = queue.shift();
      if (q.until < Date.now()) { q.no(new Error('skipped')); continue; }
      try { q.ok(await look(q.kind, q.jpeg, q.ctx)); } catch (e) { q.no(e); }
    }
    working = false;
  }
  return { status: st, ping, book: () => book, detect, ask, models, detectorHealth, ensure, warm, memory, pullView, stop: () => { clearInterval(pinger); if (saving) flush(); if (pull && pull.active) pull.stop.abort(); }, get hasVision() { return !!store.cfg.ai.visionUrl; } };
}
module.exports = { create, parse, schemaOf, words, allowed, P };
