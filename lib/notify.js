/*
 * Alerts to the phone: through the Home Assistant app (with buttons that work from anywhere, because
 * VoronCAM listens to Home Assistant), through ntfy, or both. Also keeps a few sensors in Home Assistant.
 */
'use strict';

function create(store, handlers, log) {
  const st = { ha: { ok: null, error: '' }, ntfy: { ok: null, error: '' }, listening: false };
  const set = (k, e) => { st[k] = { ok: !e, error: e ? e.message : '', at: Date.now() }; };
  const say = (e, who) => { const c = (e.cause && e.cause.code) || ''; return /ECONN|EHOST|ENET|ENOTFOUND|EAI|TimeoutError/.test(c + e.name) ? new Error(who + ' cannot be reached') : e; };

  async function ha(method, p, body) {
    const n = store.cfg.notify, tok = store.secret('haToken');
    if (!n.haUrl || !tok) throw new Error('Home Assistant is not set up');
    try {
      const r = await fetch(n.haUrl + p, { method, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (r.status === 401) throw new Error('Home Assistant refused the token');
      if (!r.ok) throw new Error('Home Assistant answered ' + r.status);
      set('ha'); return await r.json().catch(() => null);
    } catch (e) { const x = say(e, 'Home Assistant'); set('ha', x); throw x; }
  }

  function link(kind, rest, hours) { // signed, and only good for a while
    const exp = Date.now() + hours * 3600e3, t = kind + '|' + rest + '|' + exp;
    return { exp, s: store.sign(t) };
  }
  const checkLink = (kind, rest, exp, s) => +exp > Date.now() && +exp < Date.now() + 49 * 3600e3 && store.checkSign(kind + '|' + rest + '|' + (+exp), s);

  /** a: { id, title, text, level, picture: Buffer, printId, pic, buttons: [pause|fine|skip] } */
  async function send(a) {
    const n = store.cfg.notify, pub = n.publicUrl, out = [];
    const names = { pause: 'Pause print', fine: "It's fine", skip: 'Skip this part' };
    if (n.haUrl && n.haService && store.secret('haToken')) {
      const data = { tag: 'voroncam-' + a.id, group: 'voroncam', channel: a.level === 2 ? 'VoronCAM urgent' : 'VoronCAM', ttl: 0, priority: 'high', importance: a.level === 2 ? 'max' : 'default',
        push: { 'interruption-level': a.level === 2 ? 'time-sensitive' : 'active' }, actions: (a.buttons || []).map((b) => Object.assign({ action: 'VORONCAM_' + b.toUpperCase() + '_' + a.id, title: names[b] }, b === 'pause' ? { destructive: true } : {})) };
      if (pub) {
        data.url = pub + '/'; data.clickAction = pub + '/';
        if (a.printId && a.pic) { const l = link('pic', a.printId + '/' + a.pic, 48); data.image = pub + '/pic/' + a.printId + '/' + a.pic + '?e=' + l.exp + '&s=' + l.s; }
      }
      out.push(ha('POST', '/api/services/notify/' + n.haService, { title: a.title, message: a.text, data }));
    }
    if (n.ntfyUrl && n.ntfyTopic) out.push((async () => {
      try {
        const enc = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=');
        const h = { title: enc(a.title), tags: a.level === 2 ? 'rotating_light' : a.level === 1 ? 'warning' : 'white_check_mark', priority: a.level === 2 ? '5' : a.level === 1 ? '4' : '3' };
        const tok = store.secret('ntfyToken'); if (tok) h.authorization = 'Bearer ' + tok;
        if (pub) {
          h.click = pub + '/';
          const acts = (a.buttons || []).slice(0, 3).map((b) => { const l = link('act', a.id + '/' + b, 2); return 'http, ' + names[b] + ', ' + pub + '/act/' + a.id + '/' + b + '?e=' + l.exp + '&s=' + l.s + ', method=POST, clear=true'; });
          if (acts.length) h.actions = acts.join('; ');
        }
        let body = a.text;
        if (a.picture) { h.message = enc(a.text.replace(/\n/g, ' ')); h.filename = 'voroncam.jpg'; body = a.picture; }
        const r = await fetch(n.ntfyUrl + '/' + n.ntfyTopic, { method: a.picture ? 'PUT' : 'POST', headers: h, body, signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw new Error('ntfy answered ' + r.status);
        set('ntfy');
      } catch (e) { const x = say(e, 'ntfy'); set('ntfy', x); throw x; }
    })());
    const r = await Promise.allSettled(out);
    const bad = r.filter((x) => x.status === 'rejected');
    for (const b of bad) log('alert not sent: ' + b.reason.message);
    // an urgent message that reached nobody is sent again: half a minute without network must not hide a failed print
    if (a.level === 2 && !a.test && r.length && bad.length === r.length && (a.again || 0) < 4) setTimeout(() => { send(Object.assign({}, a, { again: (a.again || 0) + 1 })).catch(() => {}); }, 30e3).unref();
    return { sent: r.length - bad.length, failed: bad.map((b) => b.reason.message) };
  }

  /* sensors in Home Assistant, refreshed so they survive its restarts */
  let lastPub = '', lastAt = 0;
  async function sensors(s) {
    const n = store.cfg.notify;
    if (!n.haSensors || !n.haUrl || !store.secret('haToken')) return;
    const key = JSON.stringify(s);
    if (key === lastPub && Date.now() - lastAt < 60000) return;
    if (Date.now() - lastAt < 5000) return;
    lastPub = key; lastAt = Date.now();
    const put = (id, state, name, extra) => ha('POST', '/api/states/' + id, { state: String(state), attributes: Object.assign({ friendly_name: 'VoronCAM ' + name }, extra) });
    try {
      await put('sensor.voroncam_status', s.status, 'status', { icon: 'mdi:printer-3d', file: s.file || '', layer: s.layer || 0 });
      await put('sensor.voroncam_progress', s.progress, 'progress', { unit_of_measurement: '%', icon: 'mdi:progress-clock' });
      await put('sensor.voroncam_risk', s.risk, 'risk', { unit_of_measurement: '%', icon: 'mdi:gauge', reason: s.reason || '' });
      await put('binary_sensor.voroncam_problem', s.problem ? 'on' : 'off', 'problem', { device_class: 'problem', reason: s.reason || '' });
      await put('binary_sensor.voroncam_bed_occupied', s.bed === 'object' ? 'on' : s.bed === 'clear' ? 'off' : 'unknown', 'bed occupied', { device_class: 'occupancy' });
    } catch (e) { /* shown on the settings page */ }
  }

  /* button presses come back over Home Assistant's WebSocket */
  let ws = null, wsKey = '', retry = 0, nextTry = 0;
  function listen() {
    const n = store.cfg.notify, tok = store.secret('haToken'), key = n.haUrl && n.haService && tok ? n.haUrl + '|' + store.sign(tok) : '';
    if (key !== wsKey) { wsKey = key; retry = 0; nextTry = 0; if (ws) { try { ws.close(); } catch (e) { /* closed */ } ws = null; st.listening = false; } }
    if (!key || ws || Date.now() < nextTry) return;
    let me; try { me = ws = new WebSocket(n.haUrl.replace(/^http/, 'ws') + '/api/websocket'); } catch (e) { nextTry = Date.now() + 60000; return; }
    const seen = { at: Date.now() };
    const ping = setInterval(() => { if (Date.now() - seen.at > 90000) me.close(); else if (st.listening) me.send(JSON.stringify({ id: ++seen.id, type: 'ping' })); }, 30000);
    seen.id = 1;
    me.onmessage = (ev) => {
      seen.at = Date.now(); let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === 'auth_required') me.send(JSON.stringify({ type: 'auth', access_token: tok }));
      else if (m.type === 'auth_ok') { me.send(JSON.stringify({ id: 1, type: 'subscribe_events', event_type: 'mobile_app_notification_action' })); st.listening = true; retry = 0; } else if (m.type === 'auth_invalid') { set('ha', new Error('Home Assistant refused the token')); retry = 6; me.close(); } else if (m.type === 'event') {
        const q = /^VORONCAM_(PAUSE|FINE|SKIP)_([a-f0-9]{12})$/.exec(String(m.event && m.event.data && m.event.data.action));
        if (q) handlers.action(q[2], q[1].toLowerCase(), 'phone');
      }
    };
    me.onerror = () => {};
    me.onclose = () => { clearInterval(ping); if (ws === me) { ws = null; st.listening = false; nextTry = Date.now() + Math.min(300000, 5000 * 2 ** retry++); } };
  }
  const services = async () => { const l = await ha('GET', '/api/services'); const d = (l || []).find((x) => x.domain === 'notify'); return Object.keys((d && d.services) || {}).filter((x) => x.startsWith('mobile_app_')); };
  return { status: st, send, sensors, listen, checkLink, services, stop() { wsKey = ''; if (ws) ws.close(); } };
}
module.exports = { create };
