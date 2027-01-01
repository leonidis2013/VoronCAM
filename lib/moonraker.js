/* Talks to the printer through Moonraker's own HTTP API. Nothing is installed on the printer. */
'use strict';

class PrinterError extends Error { constructor(m, status, code) { super(m); this.status = status || 0; this.code = code || ''; } }

function create(getUrl, getKey) {
  const base = () => String(getUrl() || '').replace(/\/+$/, '');

  function explain(e, what) {
    if (e instanceof PrinterError) return e;
    const code = (e.cause && e.cause.code) || e.code || '';
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return new PrinterError('The printer took too long to answer (' + what + ')', 0, 'timeout');
    if (code === 'ECONNREFUSED') return new PrinterError('Moonraker refused the connection at ' + base() + '. Its port is usually 7125.', 0, code);
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new PrinterError('Could not find ' + base() + '. Use the printer\'s IP address; .local names usually do not work inside a container.', 0, code);
    if (/EHOSTUNREACH|ENETUNREACH|ETIMEDOUT/.test(code)) return new PrinterError('Could not reach ' + base() + '. Is the printer on?', 0, code);
    return new PrinterError(what + ' failed: ' + (code || e.message), 0, code);
  }

  async function raw(method, path, { query, body, timeoutMs = 10000, headers, text } = {}) {
    if (!base()) throw new PrinterError('Enter the printer\'s address in Settings first', 0, 'not_configured');
    const qs = query ? '?' + Object.entries(query).map(([k, v]) => (v === '' ? encodeURIComponent(k) : encodeURIComponent(k) + '=' + encodeURIComponent(v))).join('&') : '';
    const h = Object.assign({ accept: 'application/json' }, headers || {});
    const key = getKey(); if (key) h['x-api-key'] = key;
    const init = { method, headers: h, signal: AbortSignal.timeout(timeoutMs), redirect: 'error' };
    if (body !== undefined) { init.body = JSON.stringify(body); h['content-type'] = 'application/json'; }
    let res, out;
    try { res = await fetch(base() + path + qs, init); out = await res.text(); } catch (e) { throw explain(e, method + ' ' + path); }
    if (!res.ok) {
      let msg = ''; try { const j = JSON.parse(out); msg = (j.error && j.error.message) || ''; } catch (e) { /* not json */ }
      if (res.status === 401 || res.status === 403) msg = 'Moonraker refused VoronCAM. Add an API key in Settings, or add this server to trusted_clients in moonraker.conf.';
      throw new PrinterError(msg || 'Moonraker answered ' + res.status, res.status);
    }
    if (text) return out;
    let j; try { j = JSON.parse(out); } catch (e) { throw new PrinterError('That address did not answer like Moonraker', 0, 'not_moonraker'); }
    return j && 'result' in j ? j.result : j;
  }
  const get = (p, query, o) => raw('GET', p, Object.assign({ query }, o));
  const post = (p, body, o) => raw('POST', p, Object.assign({ body: body || {} }, o));
  return {
    base, get, post,
    configured: () => !!base(),
    async query(objects) { const q = {}; for (const [k, v] of Object.entries(objects)) q[k] = v || ''; const r = await get('/printer/objects/query', q); return (r && r.status) || {}; },
    objects: async () => ((await get('/printer/objects/list')) || {}).objects || [],
    webcams: async () => ((await get('/server/webcams/list')) || {}).webcams || [],
    metadata: (filename) => get('/server/files/metadata', { filename }),
    console: async (count) => ((await get('/server/gcode_store', { count: count || 1000 })) || {}).gcode_store || [],
    gcode: (script, timeoutMs) => post('/printer/gcode/script', { script }, { timeoutMs: timeoutMs || 180e3 }),
    pause: () => post('/printer/print/pause', {}, { timeoutMs: 180e3 }),
    resume: () => post('/printer/print/resume', {}, { timeoutMs: 180e3 }),
    cancel: () => post('/printer/print/cancel', {}, { timeoutMs: 180e3 }),
    /** Sends a G-code file. Moonraker wants a form here, not JSON. */
    async upload(file, text) {
      const f = new FormData(), i = file.lastIndexOf('/'); f.append('root', 'gcodes'); if (i > 0) f.append('path', file.slice(0, i)); f.append('file', new Blob([text], { type: 'text/plain' }), file.slice(i + 1));
      const key = getKey(); let r; try { r = await fetch(base() + '/server/files/upload', { method: 'POST', body: f, headers: key ? { 'x-api-key': key } : {}, signal: AbortSignal.timeout(60e3), redirect: 'error' }); } catch (e) { throw explain(e, 'Sending the file'); }
      if (!r.ok) throw new PrinterError(r.status === 401 || r.status === 403 ? 'Moonraker refused the file. Add an API key in Settings, or add this server to trusted_clients in moonraker.conf.' : 'Moonraker did not take the file (' + r.status + ')', r.status);
    },
    startPrint: (filename) => post('/printer/print/start', { filename }, { timeoutMs: 180e3 }),
    fileTail: (file, bytes) => raw('GET', '/server/files/gcodes/' + file.split('/').map(encodeURIComponent).join('/'), { text: true, headers: { range: 'bytes=-' + bytes }, timeoutMs: 60000 }).then((t) => t.slice(-bytes)),
    /** Hands over a file piece by piece until take() says it has enough. */
    async fileRead(file, take, max = 120e6) {
      const key = getKey(), stop = new AbortController(), t = setTimeout(() => stop.abort(), 180e3); let n = 0;
      try {
        const r = await fetch(base() + '/server/files/gcodes/' + file.split('/').map(encodeURIComponent).join('/'), { headers: key ? { 'x-api-key': key } : {}, signal: stop.signal, redirect: 'error' }); if (!r.ok) throw new PrinterError('Moonraker answered ' + r.status, r.status);
        const d = new TextDecoder(); for await (const b of r.body) { n += b.length; if (take(d.decode(b, { stream: true })) || n > max) break; }
      } catch (e) { throw explain(e, 'Reading the file'); } finally { clearTimeout(t); stop.abort(); }
    },
    logTail: (bytes) => raw('GET', '/server/files/logs/klippy.log', { text: true, headers: { range: 'bytes=-' + bytes }, timeoutMs: 20000 }).then((t) => t.slice(-bytes)),
    /** Camera addresses in Moonraker are often relative ("/webcam/?action=stream"): those are on the printer's web port. */
    cameraUrl(u) {
      if (!u) return '';
      if (/^https?:\/\//i.test(u)) return u;
      if (!base()) return '';
      return 'http://' + new URL(base()).host.replace(/:\d+$/, '') + (u.startsWith('/') ? u : '/' + u);
    },
  };
}
module.exports = { create, PrinterError };
