/*
 * The two pairs of eyes:
 *  - the detector (ml/): fast, only knows spaghetti-like failures, looks every few seconds
 *  - a vision language model on the Jetson (Ollama or llama.cpp, both speak the OpenAI format):
 *    slower, can answer questions about a picture
 */
'use strict';
const P = {
  overview: {
    ask: (c) => 'This is a photo from a fixed camera inside a 3D printer that is printing right now' + (c.layer ? ' (layer ' + c.layer + (c.layers ? ' of ' + c.layers : '') + ', about ' + c.z + ' mm tall)' : '') +
      '. Judge only the printed object on the bed. The toolhead, cables, belts, wiper brush, purge line, reflections in the window and things outside the printer are normal.\n' +
      'status: "failed" if there is loose tangled filament (spaghetti), the object came off the bed, or layers are clearly shifted. "warning" if corners lift, there is heavy stringing, or something looks like it is starting to go wrong. "ok" if the print looks normal or you cannot see a problem.\n' +
      'If you are not sure, say "ok" with low confidence. reason: one short sentence about what you see.',
    schema: { status: ['ok', 'warning', 'failed'], issue: ['none', 'spaghetti', 'came_off_bed', 'layer_shift', 'warping', 'stringing', 'other'] },
  },
  layer1: {
    ask: () => 'This is a close-up from a camera on the toolhead of a 3D printer, looking at the nozzle while it prints the FIRST layer on the bed. Some blur is normal.\n' +
      'Judge the plastic lines on the bed around and behind the nozzle tip.\n' +
      'adhesion: "good" if lines lie flat and touch each other or the bed. "gaps" if there are clear gaps between lines that should touch. "lifting" if lines or corners curl up. "not_sticking" if plastic is dragged along, balled up or loose. "unclear" if no printed lines can be judged.\n' +
      'blob: true only if a lump of plastic is stuck to the nozzle. reason: one short sentence.',
    schema: { adhesion: ['good', 'gaps', 'lifting', 'not_sticking', 'unclear'], blob: 'boolean' },
  },
  nozzle: {
    ask: () => 'This is a close-up from a camera on the toolhead of a 3D printer, looking at the nozzle. The printer is feeding filament right now.\n' +
      'flow: "flowing" if you can see plastic between the nozzle tip and the print, or a freshly printed line at the tip. "none" if the tip is clearly moving over the print with nothing coming out. "unclear" if you cannot tell.\n' +
      'blob: true only if a lump of plastic is stuck to the nozzle. reason: one short sentence.',
    schema: { flow: ['flowing', 'none', 'unclear'], blob: 'boolean' },
  },
  bed: {
    ask: () => 'This is a photo from a fixed camera inside a 3D printer that is not printing. Look only at the flat print bed.\n' +
      'bed: "clear" if the bed is empty (thin leftover lines or marks are fine), "object" if a printed part, tool or other thing is lying on it, "unclear" if you cannot see the bed. reason: one short sentence that names what is there.',
    schema: { bed: ['clear', 'object', 'unclear'] },
  },
};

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

function create(store) {
  const st = { detector: { ok: null, error: '', ms: 0, at: 0 }, vision: { ok: null, error: '', ms: 0, at: 0 } };
  const mark = (w, t0, e) => { st[w] = { ok: !e, error: e ? e.message : '', ms: e ? st[w].ms : Date.now() - t0, at: Date.now() }; };
  const human = (e, who) => {
    const c = (e.cause && e.cause.code) || '';
    if (e.name === 'TimeoutError') return new Error(who + ' took too long to answer');
    if (/ECONN|EHOST|ENET|ENOTFOUND|EAI/.test(c)) return new Error(who + ' cannot be reached');
    return e;
  };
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
    const t0 = Date.now(), p = P[kind], a = store.cfg.ai;
    try {
      const r = await fetch(a.visionUrl + '/v1/chat/completions', { method: 'POST', headers: headers(), signal: AbortSignal.timeout(90000),
        body: JSON.stringify({ model: a.visionModel, temperature: 0, max_tokens: 220, stream: false,
          messages: [{ role: 'user', content: [{ type: 'text', text: p.ask(ctx || {}) + '\nAnswer with JSON only.' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpeg.toString('base64') } }] }],
          response_format: { type: 'json_schema', json_schema: { name: kind, strict: true, schema: schemaOf(p) } } }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j.error && (j.error.message || j.error)) || 'The vision model answered ' + r.status);
      const v = parse(kind, j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content);
      mark('vision', t0); v.ms = Date.now() - t0; return v;
    } catch (e) { const h = human(e, 'The vision model'); mark('vision', t0, h); throw h; }
  }
  async function models() {
    try {
      const r = await fetch(store.cfg.ai.visionUrl + '/v1/models', { headers: headers(), signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error('It answered ' + r.status);
      return ((await r.json()).data || []).map((m) => String(m.id)).slice(0, 100);
    } catch (e) { throw human(e, 'The Jetson'); }
  }
  async function detectorHealth() {
    try { const j = await (await fetch(store.cfg.ai.detectorUrl + '/health', { signal: AbortSignal.timeout(5000) })).json(); if (!j.ready) st.detector = { ok: false, error: j.error || j.status, ms: 0, at: Date.now() }; else if (!st.detector.ok) st.detector = { ok: true, error: '', ms: 0, at: Date.now() }; return j; } catch (e) { const h = human(e, 'The detector'); st.detector = { ok: false, error: h.message, ms: 0, at: Date.now() }; throw h; }
  }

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
  return { status: st, detect, ask, models, detectorHealth, get hasVision() { return !!store.cfg.ai.visionUrl; } };
}
module.exports = { create, parse, schemaOf, P };
