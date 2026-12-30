/* VoronCAM page. Text from the printer or the AI always goes through esc(). */
'use strict';
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const root = $('#root');
const ic = { live: '<svg class="i" viewBox="0 0 24 24"><path d="M3 7h12v10H3zM15 11l6-3v8l-6-3"/></svg>', prints: '<svg class="i" viewBox="0 0 24 24"><path d="M4 5h16v14H4zM10 9l5 3-5 3z"/></svg>', trends: '<svg class="i" viewBox="0 0 24 24"><path d="M4 4v16h16M8 15l4-5 3 3 5-7"/></svg>', settings: '<svg class="i" viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>', theme: '<svg class="i" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9z"/></svg>', out: '<svg class="i" viewBox="0 0 24 24"><path d="M9 4H5v16h4M15 8l4 4-4 4M19 12H9"/></svg>', full: '<svg class="i" viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>' };
const PANEL = location.pathname === '/panel', PKEY = PANEL ? (location.hash.slice(1) || (() => { try { return localStorage.getItem('vc-panel') || ''; } catch (e) { return ''; } })()) : '';
if (PANEL) { document.body.classList.add('panel'); try { if (PKEY) localStorage.setItem('vc-panel', PKEY); } catch (e) { /* no storage in the frame: the address still has it */ } }
let ticket = ''; const media = (u) => ticket ? u + (u.includes('?') ? '&' : '?') + 't=' + ticket : u;
const small = () => matchMedia('(max-width:720px)').matches || (navigator.connection && (navigator.connection.saveData || /2g|3g/.test(navigator.connection.effectiveType || '')));
let S = null, tab = 'live', timer = 0, view = null;

async function call(path, body, raw) {
  const h = PANEL ? { authorization: 'Panel ' + PKEY } : {};
  const r = await fetch(path, body === undefined ? { headers: h, credentials: PANEL ? 'omit' : 'same-origin' } : { method: 'POST', credentials: PANEL ? 'omit' : 'same-origin', headers: { 'content-type': 'application/json', 'x-voroncam': '1', ...h }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  if (r.status === 401 && !path.startsWith('/api/auth/')) { if (path !== '/api/panel') gate(); throw new Error('Signed out'); }
  if (j.confirm && !raw) { if (await confirmMe()) return call(path, body, true); throw new Error('Not changed'); }
  throw new Error(j.error || 'It did not work (' + r.status + ')');
}
let tt; function toast(m, bad) { const t = $('#toast'); t.textContent = m; t.className = 'toast show' + (bad ? ' badt' : ''); clearTimeout(tt); tt = setTimeout(() => { t.className = 'toast'; }, bad ? 6000 : 2800); }
const tryIt = async (f, btn) => { if (btn) btn.disabled = true; try { return await f(); } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; } };
function ask(title, html, yes, danger) {
  return new Promise((ok) => {
    $('#modal').innerHTML = `<div class="scrim"><div class="modal" role="dialog" aria-modal="true"><h3>${esc(title)}</h3><div>${html}</div><div class="row"><button data-no>${yes ? 'Back' : 'Close'}</button>${yes ? `<button data-yes class="${danger ? 'danger' : 'pri'}">${esc(yes)}</button>` : ''}</div></div></div>`;
    const done = (v) => { const out = v && $('#modal input') ? $('#modal input').value || true : v; $('#modal').innerHTML = ''; ok(out); };
    $('#modal [data-no]').onclick = () => done(false); if (yes) $('#modal [data-yes]').onclick = () => done(true);
    $('#modal').onkeydown = (e) => { if (e.key === 'Escape') done(false); if (e.key === 'Enter' && yes && e.target.tagName === 'INPUT') done(true); };
    ($('#modal input') || $('#modal [data-yes]') || $('#modal [data-no]')).focus();
  });
}
const dur = (s) => { if (s == null) return '–'; s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h ? h + ' h ' + m + ' min' : m ? m + ' min' : s + ' s'; };
const clock = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), z = (n) => String(n).padStart(2, '0'); return (h ? h + ':' + z(Math.floor(s % 3600 / 60)) : Math.floor(s / 60)) + ':' + z(s % 60); };
const when = (t) => t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '–';
const gb = (b) => b == null ? '–' : b > 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round((b || 0) / 1e6) + ' MB';
const dot = (t) => t && !/[.!?]$/.test(t) ? t + '.' : t || '';
const nice = (f) => String(f || '').replace(/\.gcode$/i, '');
const CK = { failure: 'Failed print', firstLayer: 'First layer', runout: 'Filament', nozzle: 'Nozzle', camera: 'Cameras', bed: 'Bed clear' };
const STAT = { completed: ['ok', 'Finished'], cancelled: ['', 'Cancelled'], error: ['bad', 'Error'], 'klipper stopped': ['bad', 'Klipper stopped'], lost: ['bad', 'Lost contact'], interrupted: ['warn', 'Interrupted'], printing: ['acc', 'Printing'] };

/* ---------- passkeys ---------- */
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const un64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function passkeyIn() {
  const o = await call('/api/auth/passkey/options', {});
  const c = await navigator.credentials.get({ publicKey: { challenge: un64(o.challenge), rpId: o.rpId, userVerification: 'required', timeout: 120000 } });
  await call('/api/auth/passkey/login', { id: b64(c.rawId), clientDataJSON: b64(c.response.clientDataJSON), authenticatorData: b64(c.response.authenticatorData), signature: b64(c.response.signature) });
}
async function passkeyNew(name) {
  const o = await call('/api/auth/passkey/new', {});
  const c = await navigator.credentials.create({ publicKey: { challenge: un64(o.challenge), rp: o.rp, user: { id: un64(o.user.id), name: o.user.name, displayName: o.user.displayName }, pubKeyCredParams: [-7, -8, -257].map((alg) => ({ type: 'public-key', alg })), excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: un64(id) })), authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, attestation: 'none', timeout: 120000 } });
  await call('/api/auth/passkey/add', { name, id: b64(c.rawId), clientDataJSON: b64(c.response.clientDataJSON), attestationObject: b64(c.response.attestationObject) });
}
const pkErr = (e) => e.name === 'NotAllowedError' ? new Error('No passkey was used') : e.name === 'InvalidStateError' ? new Error('This device already has a passkey here') : e;

async function gate() {
  clearTimeout(timer); if (view && view.stop) view.stop(); view = null; S = null;
  if (PANEL) {
    try { const c = await call('/api/panel'); ticket = c.ticket; bedSize = c.bed; clearInterval(gate.t); gate.t = setInterval(async () => { try { ticket = (await call('/api/panel')).ticket; } catch (e) { /* later */ } }, 3600e3); return shell(); } catch (e) {
      root.innerHTML = `<div class="gate"><form><img src="/logo.svg" alt=""><h1>Voron<i>CAM</i></h1><p style="text-align:center">${e.message === 'Signed out' ? 'This panel link does not work here. Make a new one in VoronCAM under Settings, Security, and use VoronCAM\'s home network address.' : 'VoronCAM is not answering. Trying again…'}</p></form></div>`; setTimeout(gate, 10000); return;
    }
  }
  let a; try { a = await call('/api/auth/status'); } catch (e) { root.innerHTML = '<div class="gate"><form><p>VoronCAM is not answering. Trying again…</p></form></div>'; setTimeout(gate, 3000); return; }
  if (a.signedIn) return shell();
  const name = '<img src="/logo.svg" alt=""><h1>Voron<i>CAM</i></h1>';
  if (a.setup) {
    root.innerHTML = `<div class="gate"><form>${name}<p class="note" style="margin:0;text-align:center">Create your login. The setup code is in the app's log.</p>
      <label>Setup code<input name="code" autocomplete="off" autocapitalize="characters" required></label><label>User name<input name="name" autocomplete="username" required></label>
      <label>Password, 12 characters or more<input name="password" type="password" autocomplete="new-password" minlength="12" required></label><label>Password again<input name="again" type="password" autocomplete="new-password" required></label>
      <div class="err" role="alert"></div><button class="pri">Create login</button></form></div>`;
  } else {
    root.innerHTML = `<div class="gate"><form>${name}${a.passkey ? '<button type="button" class="pri" data-pk>Sign in with a passkey</button>' : ''}
      ${a.password ? `<label>User name<input name="name" autocomplete="username webauthn" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><div class="err" role="alert"></div><button class="${a.passkey ? '' : 'pri'}">Sign in</button>` : `<div class="err" role="alert"></div><p class="note" style="text-align:center">${a.passkey ? 'Passwords only work on your home network.' : 'From outside, a passkey is needed. Open VoronCAM at the address where you made it.'}</p>`}</form></div>`;
  }
  const f = $('form'), err = $('.err');
  const pk = $('[data-pk]'); if (pk) pk.onclick = async () => { err.textContent = ''; pk.disabled = true; try { await passkeyIn(); shell(); } catch (e) { err.textContent = pkErr(e).message; } pk.disabled = false; };
  f.onsubmit = async (ev) => {
    ev.preventDefault(); const d = Object.fromEntries(new FormData(f)); err.textContent = '';
    if (a.setup && d.password !== d.again) { err.textContent = 'The two passwords are not the same'; return; }
    const b = $('button:not([type=button])', f); if (!b) return; b.disabled = true;
    try { await call(a.setup ? '/api/auth/setup' : '/api/auth/login', d); if (a.setup) tab = 'settings'; shell(); } catch (e) { err.textContent = e.message; b.disabled = false; }
  };
  const first = $('input', f); if (first && !a.passkey) first.focus();
}
async function confirmMe() {
  const a = await call('/api/auth/status');
  if (a.passkey) { try { await passkeyIn(); return true; } catch (e) { if (!a.password) { toast(pkErr(e).message, true); return false; } } }
  const pw = await ask('Confirm it is you', '<p class="note">This changes who can get in or where keys are sent.</p><input type="password" autocomplete="current-password" aria-label="Password" placeholder="Password" style="width:100%">', 'Confirm');
  if (!pw || pw === true) return false;
  try { await call('/api/auth/confirm', { password: pw }); return true; } catch (e) { toast(e.message, true); return false; }
}

/* ---------- frame ---------- */
function shell() {
  root.innerHTML = `<header><a class="brand" href="${PANEL ? "#" : "/"}"><img src="/logo.svg" alt=""><span>Voron<i>CAM</i></span></a><nav>${[['live', 'Live'], ['prints', 'Prints'], ['trends', 'Trends']].concat(PANEL ? [] : [['settings', 'Settings']]).map(([k, t]) => `<button data-tab="${k}">${ic[k]}<span>${t}</span></button>`).join('')}</nav><div class="grow"></div><div id="top" class="row"></div><button class="icon" data-theme-btn title="Light, dark or automatic" aria-label="Change theme">${ic.theme}</button>${PANEL ? '' : `<button class="icon" data-out title="Sign out" aria-label="Sign out">${ic.out}</button>`}</header><main id="main"></main>`;
  $$('[data-tab]').forEach((b) => { b.onclick = () => go(b.dataset.tab); });
  if (!PANEL) $('[data-out]').onclick = () => tryIt(async () => { await call('/api/auth/logout', {}); gate(); });
  $('[data-theme-btn]').onclick = () => { let p = 'auto'; try { p = localStorage.getItem('vc-theme') || 'auto'; } catch (e) { /* none */ } const n = { auto: 'light', light: 'dark', dark: 'auto' }[p]; try { localStorage.setItem('vc-theme', n); } catch (e) { /* none */ } vcTheme(); toast({ auto: 'Theme follows this device', light: 'White and teal', dark: 'Dark gray and teal' }[n]); };
  go(tab); poll();
}
function go(t, arg) {
  if (view && view.stop && view.stop() === false) return;
  tab = t; $$('[data-tab]').forEach((b) => b.classList.toggle('on', b.dataset.tab === (t === 'print' ? 'prints' : t)));
  view = { live: Live, prints: Prints, print: Print, trends: Trends, settings: Settings }[t](arg) || {}; scrollTo(0, 0); if (S && view.state) view.state(S);
}
async function poll() {
  clearTimeout(timer);
  try { S = await call('/api/state'); top_(); if (view && view.state) view.state(S); } catch (e) { if (!S && !$('header')) return; const t = $('#top'); if (t) t.innerHTML = '<span class="pill bad">Not connected</span>'; }
  if ($('header')) timer = setTimeout(poll, document.hidden ? 10000 : 2000);
}
function top_() {
  const p = S.printer, on = p.online && !/klipper/.test(p.status);
  $('#top').innerHTML = `<span class="pill ${on ? (S.print ? 'acc' : 'ok') : 'bad'}">${esc(p.name)}: ${esc(p.status)}</span>` + (S.print && S.print.recording ? '<span class="pill rec hidesm">Recording</span>' : '') + (S.armed ? '' : '<span class="pill warn">Alerts only</span>') + (S.update ? `<span class="pill plain acc hidesm">Update ${esc(S.update)} is out</span>` : '');
  document.title = (S.alerts.length ? '(!) ' : '') + (S.print ? Math.round(S.print.progress) + '% ' : '') + 'VoronCAM';
}

/* ---------- bed map ---------- */
let bedSize = [350, 350];
const area = (q) => { const x = q.map((p) => p[0]), y = q.map((p) => p[1]); return (Math.max(...x) - Math.min(...x)) * (Math.max(...y) - Math.min(...y)); }; // small parts are drawn last, so they can be selected
function bedMap(parts, dots, pos, click) {
  const [W, H] = bedSize, Y = (y) => H - y, C = { good: 'var(--ok)', gaps: 'var(--warnbg)', lifting: 'var(--bad)', not_sticking: 'var(--bad)' };
  let g = ''; for (let i = 50; i < Math.max(W, H); i += 50) g += (i < W ? `<path d="M${i} 0V${H}"/>` : '') + (i < H ? `<path d="M0 ${i}H${W}"/>` : '');
  return `<svg class="bed" viewBox="-4 -4 ${W + 8} ${H + 8}" role="img" aria-label="Bed seen from above"><rect width="${W}" height="${H}" rx="6" fill="var(--card)" stroke="var(--line)"/><g stroke="var(--line)" stroke-width=".7">${g}</g>
  ${parts.filter((p) => p.polygon.length).map((p) => [p, area(p.polygon)]).sort((a, b) => b[1] - a[1]).map(([p]) => `<path class="part ${p.now ? 'now' : ''} ${p.skipped ? 'skip' : ''}" ${click && !p.skipped ? `tabindex="0" role="button" aria-label="Skip ${esc(p.name)}" data-part="${esc(p.name)}"` : ''} d="M${p.polygon.map((q) => q[0] + ' ' + Y(q[1])).join('L')}Z"><title>${esc(p.name)}${p.skipped ? ' (skipped)' : ''}</title></path>`).join('')}
  ${dots.map((d) => d.a === 'good' ? `<circle cx="${d.x}" cy="${Y(d.y)}" r="4" fill="${C.good}" stroke="var(--card)"/>` : `<path d="M${d.x - 6} ${Y(d.y) + 5}h12l-6-11z" fill="${C[d.a]}" stroke="var(--card)"><title>${esc(d.a.replace('_', ' '))}</title></path>`).join('')}
  ${pos ? `<g stroke="var(--fg)" stroke-width="2"><circle cx="${pos[0]}" cy="${Y(pos[1])}" r="5" fill="none"/></g>` : ''}</svg>`;
}

const camTag = (c) => c ? `<span class="ctag">${c === 'nozzle' ? 'Nozzle camera' : 'Main camera'}</span> ` : '';

/* ---------- graphs with pens ---------- */
const PENC = ['Teal', 'Orange', 'Violet', 'Pink', 'Blue', 'Olive', 'Gray'];
let penCat = {}; // key -> { name, unit, group, value }
async function loadPens() { const r = await call('/api/pens'); penCat = Object.fromEntries(r.pens.map((p) => [p.key, p])); return r.graphs; }
const KNOWN = { extruder: 'Hotend', heater_bed: 'Bed' };
const penInfo = (k) => penCat[k] || { name: { 'm:flow': 'Flow', 'm:speed': 'Speed', 'j:layer': 'Layer', 'j:done': 'Progress' }[k] || (KNOWN[k.slice(2)] || k.slice(2)) + (k.startsWith('g:') ? ' target' : k.startsWith('w:') ? ' power' : ''), unit: { t: '°C', g: '°C', w: '%', f: '%', r: '%' }[k[0]] || { 'm:flow': 'mm³/s', 'm:speed': 'mm/s', 'j:layer': 'layer' }[k] || '', group: 'Not reported now' };
const fmtPen = (v, u) => v == null ? '–' : (u === 'layer' || u === 'bytes' || u === 'retries' || Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : v.toFixed(Math.abs(v) < 10 && u !== '°C' ? 2 : 1)) + (u && u !== 'layer' ? ' ' + u : '');
const gdata = {};
/** Pens with different units are drawn in strips under each other, so each strip has one honest scale. */
function graphHtml(id, g, data, x0, x1, ends) {
  const units = []; for (const p of g.pens) { const u = penInfo(p.src).unit; if (!units.includes(u)) units.push(u); }
  const H = [0, 90, 140, 220][g.size]; gdata[id] = { x0, x1, pens: [] };
  const X = (t) => ((t - x0) / (x1 - x0 || 1) * 1000).toFixed(1), gap = (x1 - x0) / 25;
  const strips = units.map((u) => {
    const ps = g.pens.map((p, i) => [p, i]).filter(([p]) => penInfo(p.src).unit === u).map(([p, i]) => { let v = data[p.src] || []; const f = v.findIndex((q) => q[0] >= x0); v = f < 0 ? [] : v.slice(Math.max(0, f - 1)); return { p, i, v }; });
    let a = Infinity, b = -Infinity; for (const { v } of ps) for (const q of v) { if (q[1] < a) a = q[1]; if (q[1] > b) b = q[1]; }
    const none = a === Infinity; if (none) { a = 0; b = 1; }
    const span = { '°C': 1, '%': 2, layer: 2 }[u] || Math.max(1e-6, Math.abs(b) * 0.02) || 1; if (b - a < span) { const m = (a + b) / 2; a = m - span / 2; b = m + span / 2; } else { const pad = (b - a) * 0.04; if (a !== 0) a -= pad; b += pad; }
    if (units[0] === u) { if (g.min != null) a = g.min; if (g.max != null) b = g.max; if (b <= a) b = a + span; }
    const Y = (y) => (H - 3 - (Math.max(a, Math.min(b, y)) - a) / (b - a) * (H - 6)).toFixed(1);
    const lines = ps.map(({ p, v }) => { let d = '', last = null; for (const q of v) { d += (last === null || q[0] - last > gap ? 'M' : 'L') + X(q[0]) + ' ' + Y(q[1]); last = q[0]; } return d ? `<path class="pen ${p.style}" style="stroke:var(--p${p.color})" d="${d}"/>` : ''; }).join('');
    ps.forEach(({ p, i, v }) => { gdata[id].pens[i] = { v, u }; void p; });
    const mid = (H / 2).toFixed(1);
    return `<div class="strip"><svg viewBox="0 0 1000 ${H}" style="height:${H}px" preserveAspectRatio="none" aria-hidden="true"><path class="gr" d="M0 3H1000M0 ${mid}H1000M0 ${H - 3}H1000"/>${lines}</svg><span class="ax" style="top:4px">${fmtPen(b, u)}</span><span class="ax" style="bottom:4px">${fmtPen(a, u)}</span>${none ? '<span class="none">No values yet</span>' : ''}</div>`;
  }).join('');
  return `<h4>${esc(g.name)}</h4><div class="leg">${g.pens.map((p, i) => `<span><i class="${p.style}" style="border-color:var(--p${p.color})"></i>${esc(penInfo(p.src).name)} <b data-pv="${i}"></b></span>`).join('')}</div>${strips || '<p class="note">This graph has no pens yet.</p>'}<div class="cx" hidden></div><div class="ends"><span>${ends[0]}</span><span data-at-x></span><span>${ends[1]}</span></div>`;
}
/** Shows the values at one moment; null means the newest. */
function graphAt(el, x, label) {
  const G = gdata[el.dataset.g]; if (!G) return; const cx = $('.cx', el); if (cx) { cx.hidden = x == null; if (x != null) cx.style.left = Math.max(0, Math.min(100, (x - G.x0) / (G.x1 - G.x0 || 1) * 100)) + '%'; }
  G.pens.forEach((p, i) => { const o = $(`[data-pv="${i}"]`, el); if (!o) return; const v = p.v; if (!v.length) { o.textContent = '–'; return; } let q = v[v.length - 1]; if (x != null) { let lo = 0, hi = v.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (v[m][0] <= x) lo = m; else hi = m - 1; } q = v[lo]; } o.textContent = fmtPen(q[1], p.u); });
  const t = $('[data-at-x]', el); if (t) t.textContent = x == null ? '' : label(x);
}
const graphX = (el, e) => { const G = gdata[el.dataset.g], r = $('.strip', el).getBoundingClientRect(); return G.x0 + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (G.x1 - G.x0); };
const ago = (ms) => ms < 45e3 ? 'now' : Math.round(ms / 60e3) + ' min ago';

/** Graphs that run along with the printer. */
function liveGraphs(preview) {
  let gs = [], buf = {}, from = 0, dead = false, busy = false, again = false, skew = 0, had = ''; const at = {};
  const box = () => $(preview ? '#gprev' : '#gl');
  const keys = () => [...new Set(gs.flatMap((g) => g.pens.map((p) => p.src)))];
  const draw = () => {
    const b = box(); if (!b) return; const now = Date.now() + skew;
    gs.forEach((g, i) => { let el = $(`[data-g="L${i}"]`, b); if (!el) { el = document.createElement('div'); el.className = 'graph'; el.dataset.g = 'L' + i; b.append(el); el.onpointermove = (e) => { if (!gdata[el.dataset.g] || !$('.strip', el)) return; at[i] = graphX(el, e); graphAt(el, at[i], (x) => ago(Date.now() + skew - x)); }; el.onpointerleave = () => { at[i] = null; graphAt(el, null); }; }
      el.innerHTML = (() => { const first = Math.min(now - 120e3, ...g.pens.map((p) => (buf[p.src] && buf[p.src][0] ? buf[p.src][0][0] : now))), x0 = Math.max(now - g.minutes * 60e3, first); return graphHtml('L' + i, g, buf, x0, now, [ago(now - x0), 'now']); })(); graphAt(el, at[i], (x) => ago(now - x)); });
  };
  const set = (list) => { gs = list; const b = box(); if (b) b.innerHTML = ''; if (keys().join() !== had) { had = keys().join(); buf = {}; from = 0; } // the list may have been changed in place if (b && !preview) b.parentElement.hidden = !gs.length; draw(); step(); };
  async function step() {
    if (busy) { again = true; return; } if (dead || !gs.length || document.hidden) return; busy = true;
    try {
      const k = keys(); if (k.length) { const start = Math.max(from, Date.now() + skew - Math.max(...gs.map((g) => g.minutes)) * 60e3); const r = await call('/api/live-values?from=' + Math.floor(start) + '&keys=' + encodeURIComponent(k.join(','))); if (dead) return; skew = r.now - Date.now(); if (keys().join() !== k.join()) return;
        for (const x of k) { const b = buf[x] = (buf[x] || []).concat(r.series[x] || []); if (b.length) from = Math.max(from, b[b.length - 1][0]); const cut = r.now - 7300e3; while (b.length && b[0][0] < cut) b.shift(); } }
      draw();
    } catch (e) { /* the next round */ } finally { busy = false; if (again) { again = false; step(); } }
  }
  const t = setInterval(step, 3000); if (!preview) loadPens().then((g) => { if (!dead) set(g.filter((x) => x.live)); }).catch(() => {});
  return { set, stop() { dead = true; clearInterval(t); } };
}

/* ---------- live ---------- */
/**
 * Shows a camera by fetching one picture after another. Nothing stays open when the page is left, it
 * stops while the page is hidden, and after a hiccup it goes on by itself with the last picture still up.
 */
function feed(img, k, status) {
  let on = true, after = -1, last = 0, url = '', ac = null, wake = null, fails = 0;
  const nap = (ms) => new Promise((r) => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });
  const back = () => { if (!document.hidden && on) { fails = 0; if (Date.now() - last > 4000 && ac) ac.abort(); if (wake) wake(); } };
  document.addEventListener('visibilitychange', back); addEventListener('pageshow', back); addEventListener('online', back);
  (async () => {
    while (on) {
      if (document.hidden) { await nap(60000); continue; }
      const t = Date.now(); ac = new AbortController(); const stuck = setTimeout(() => ac.abort(), 14000);
      try {
        const r = await fetch('/api/cam/' + k + '?after=' + after + (small() ? '&small' : ''), { signal: ac.signal, cache: 'no-store', credentials: PANEL ? 'omit' : 'same-origin', headers: PANEL ? { authorization: 'Panel ' + PKEY } : {} });
        if (r.status === 401) { on = false; if (!PANEL) gate(); break; }
        if (r.status === 200) {
          const b = await r.blob(); if (!on) break; const u = URL.createObjectURL(b);
          await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = u; }); if (url) URL.revokeObjectURL(url); url = u;
          after = +r.headers.get('x-frame'); last = Date.now(); fails = 0; status(''); img.classList.remove('old');
        } else if (r.status !== 204) throw new Error((await r.json().catch(() => ({}))).error || 'The camera is not answering');
        await nap(Math.max(0, (small() ? 300 : 110) - (Date.now() - t)));
      } catch (e) {
        if (!on) break; fails++;
        if (!last) status(e.name === 'AbortError' || /fetch|load failed|network/i.test(e.message) ? 'Connecting…' : e.message); else if (Date.now() - last > 5000) { img.classList.add('old'); status('Reconnecting…'); }
        await nap(Math.min(5000, 400 * fails));
      } finally { clearTimeout(stuck); }
    }
  })();
  return () => { on = false; if (ac) ac.abort(); if (wake) wake(); if (url) URL.revokeObjectURL(url); document.removeEventListener('visibilitychange', back); removeEventListener('pageshow', back); removeEventListener('online', back); };
}
function Live() {
  $('#main').innerHTML = `<div id="al"></div><div class="live"><div class="stack"><div class="cams" id="cams"></div><div class="card" id="job"></div><div class="card gcard" hidden><h2>Graphs</h2><div id="gl"></div></div><div class="card evcard"><h2>What happened</h2><div class="scroll" id="evs"></div></div></div><div class="stack"><div class="card" id="cks"></div><div class="card" id="bed"></div></div></div>`;
  let cams = '', lastAl = '', lastBed = '', lastEv = '';
  call('/api/panel').then((r) => { bedSize = r.bed; view.turn = r.cameras; if (S && view.state) view.state(S); }).catch(() => {});
  const tf = (id) => { const c = view.turn && view.turn[id]; if (!c) return ''; return 'transform:' + (c.rotate ? 'rotate(' + c.rotate + 'deg) ' : '') + (c.flipH ? 'scaleX(-1) ' : '') + (c.flipV ? 'scaleY(-1)' : '') + (c.rotate % 180 ? ' scale(.5625)' : ''); };
  let feeds = []; const live = liveGraphs();
  const vis = () => { if (!document.hidden) poll(); };
  document.addEventListener('visibilitychange', vis);
  return {
    stop() { document.removeEventListener('visibilitychange', vis); feeds.forEach((f) => f()); feeds = []; live.stop(); },
    state(s) {
      const key = ['overview', 'nozzle'].map((k) => s.cams[k].on).join();
      if (key !== cams) {
        feeds.forEach((f) => f()); cams = key; const on = ['overview', 'nozzle'].filter((k) => s.cams[k].on); $('#cams').classList.toggle('one', on.length < 2);
        $('#cams').innerHTML = on.length ? on.map((k) => `<div class="cam" data-cam="${k}"><img alt="${k === 'overview' ? 'Main camera' : 'Nozzle camera'}" src="data:,"><div class="tag"><b></b><span>${k === 'overview' ? 'Main' : 'Nozzle'}</span></div><div class="msg" hidden></div><div class="bx"></div><button class="icon full" aria-label="Full screen">${ic.full}</button></div>`).join('') : '<div class="cam"><div class="msg">No cameras yet. Choose them in Settings, under Printer and cameras.</div></div>';
        feeds = $$('#cams [data-cam]').map((el) => feed($('img', el), el.dataset.cam, (t) => { const m = $('.msg', el); m.textContent = t; m.hidden = !t; }));
        if (PANEL && on.length > 1) $$('#cams .cam').forEach((c) => { c.addEventListener('click', (e) => { const inset = (c.dataset.cam === 'nozzle') !== $('#cams').classList.contains('swap'); if (inset && !e.target.closest('.full')) $('#cams').classList.toggle('swap'); }); });
        $$('.cam .full').forEach((b) => { b.onclick = () => { const c = b.parentElement; if (document.fullscreenElement) document.exitFullscreen(); else if (c.requestFullscreen && !PANEL) c.requestFullscreen().catch(() => c.classList.toggle('big')); else c.classList.toggle('big'); }; }); // iPhones and panels: fill the page instead
      }
      for (const el of $$('[data-cam]')) {
        const k = el.dataset.cam, c = s.cams[k]; if (el.dataset.tf !== tf(k)) { el.dataset.tf = tf(k); $('img', el).setAttribute('style', tf(k)); } $('.tag', el).classList.toggle('off', !c.live); $('.tag span', el).textContent = (k === 'overview' ? 'Main' : 'Nozzle') + (c.problem && c.live ? ': check picture' : '');
        if (k === 'overview') $('.bx', el).innerHTML = s.boxes.map((b) => `<div class="box" style="left:${(b[0] - b[2] / 2) * 100}%;top:${(b[1] - b[3] / 2) * 100}%;width:${b[2] * 100}%;height:${b[3] * 100}%"></div>`).join('');
      }
      const al = JSON.stringify(s.alerts.map((a) => [a.id, a.status, a.level, a.error, a.pic, a.part]));
      if (al !== lastAl) {
        lastAl = al;
        $('#al').innerHTML = s.alerts.map((a) => `<div class="alert l${a.level}" data-id="${a.id}">${a.pic ? `<img src="${media(`/api/media/${a.printId}/pics/${esc(a.pic)}`)}" alt="">` : ''}<div class="grow"><h3>${esc(a.title)}</h3>${a.cam ? `<div style="margin:-1px 0 6px">${camTag(a.cam)}</div>` : ''}<p>${esc(dot(a.text))} <span data-left></span>${a.error ? `<br><b class="bad">${esc(a.error)}</b>` : ''}</p><div class="row">${a.status === 'open' && !['crash', 'camera', 'bed'].includes(a.check) ? '<button class="pri" data-do="pause">Pause print</button><button data-do="fine">It\'s fine</button>' : '<button data-do="close">Close</button>'}${a.part && a.status === 'open' ? `<button data-do="skip">Skip only ${esc(a.part)}</button>` : ''}${a.check === 'nozzle' && a.status === 'open' ? '<button data-ref>This is the new normal view</button>' : ''}</div></div></div>`).join('');
        $$('#al [data-do]').forEach((b) => { b.onclick = () => tryIt(async () => { await call('/api/alert/' + b.closest('.alert').dataset.id + '/' + b.dataset.do, {}); toast('Done'); poll(); }, b); });
        $$('#al [data-ref]').forEach((b) => { b.onclick = () => tryIt(async () => { await call('/api/nozzle-view', {}); await call('/api/alert/' + b.closest('.alert').dataset.id + '/fine', {}); poll(); }, b); });
      }
      for (const a of s.alerts) { const e = $(`[data-id="${a.id}"] [data-left]`); if (e) e.textContent = a.status === 'paused' ? 'The print is paused.' : a.status === 'pausing' ? 'Pausing now…' : a.pauseAt ? 'Pausing in ' + clock((a.pauseAt - Date.now()) / 1000) + ' unless you say it is fine.' : ''; }
      const p = s.print, T = s.temps, t1 = (k) => T[k] ? `<b>${T[k].now.toFixed(1)}°</b>${T[k].target ? ` <small>of ${T[k].target}°</small>` : ''}` : '–';
      const extra = Object.keys(T).filter((k) => !['extruder', 'heater_bed'].includes(k)).slice(0, 4);
      $('#job').innerHTML = (p ? `<div class="job"><div class="grow"><div class="name">${esc(nice(p.file))}</div><div class="note">${p.crash ? 'Klipper stopped. The last minutes are being saved.' : p.heating ? 'Heating, homing and leveling' : p.state === 'paused' ? 'Paused' : 'Layer ' + p.layer + (p.layers ? ' of ' + p.layers : '') + (p.left ? ', about ' + dur(p.left) + ' left' : '')}</div></div><div class="row">${p.state === 'paused' ? '<button data-c="resume" class="pri">Resume</button>' : '<button data-c="pause">Pause</button>'}<button class="danger" data-c="cancel">Cancel print</button></div></div><div class="bar" style="margin-top:12px"><i style="width:${p.progress}%"></i></div>` : `<div class="job"><div class="grow"><div class="name">${s.printer.online ? 'Nothing is printing' : s.printer.status === 'not set up' ? 'Welcome to VoronCAM' : 'The printer is not answering'}</div><div class="note">${esc(s.printer.online ? 'Recording and checks start by themselves with the next print.' : s.printer.error || 'Start in Settings: enter the printer\'s address, then choose the cameras.')}</div></div>${s.printer.status === 'not set up' ? '<button class="pri" data-set>Open Settings</button>' : ''}</div>`)
        + `<div class="facts">${p ? `<div><span>Done</span><b>${p.progress.toFixed(0)}%</b></div><div><span>Elapsed</span><b>${dur(p.elapsed)}</b></div><div><span>Height</span><b>${esc(p.z)} <small>mm</small></b></div>` : ''}<div><span>Hotend</span>${t1('extruder')}</div><div><span>Bed</span>${t1('heater_bed')}</div>${extra.map((k) => `<div><span>${esc(k.replace(/^\w+ /, ''))}</span>${t1(k)}</div>`).join('')}</div>`;
      const st = $('[data-set]'); if (st && !PANEL) st.onclick = () => go('settings');
      $$('[data-c]').forEach((b) => { b.onclick = async () => { const d = b.dataset.c; if (d === 'cancel' && !(await ask('Cancel this print?', '<p>This cannot be undone.</p>', 'Cancel print', true))) return; if (d === 'resume' && !(await ask('Resume the print?', '<p>The toolhead moves and heats right away. Check the camera first.</p>', 'Resume'))) return; toast('Sent, the printer finishes its current move first'); tryIt(() => call('/api/control', { do: d }), b); }; });
      $('#cks').innerHTML = `<h2>Checks</h2>` + Object.entries(CK).filter(([k]) => k !== 'bed').map(([k, n]) => { const c = s.checks[k]; return `<div class="ck l${c.level}"><b>${n}</b><span class="v">${!c.on ? 'Off' : !p ? 'Waiting for a print' : ['firstLayer'].includes(k) && !s.ai.vision.set ? 'Needs the vision AI' : k === 'firstLayer' && p.layer > 1 && !c.level ? (c.seen ? 'Done' : 'Not checked') : !c.seen ? (p.heating ? 'Starts with the first layer' : 'Not looked yet') : c.snoozed ? 'Quiet for ' + c.snoozed + ' min' : c.level === 2 ? 'Bad' : c.level ? 'Watch' : 'Good'}</span><div class="bar"><i style="width:${c.risk}%"></i><u style="left:38%"></u><u style="left:78%"></u></div>${c.detail && c.level ? `<div class="note">${esc(c.detail)}</div>` : ''}</div>`; }).join('')
        + `<div class="ck"><b>Detector</b><span class="v ${s.ai.detector.ok === false ? 'bad' : ''}">${s.ai.detector.ok === false ? esc(s.ai.detector.error) : s.ai.detector.ok ? 'Working' : 'Starting'}</span></div><div class="ck"><b>Vision AI</b><span class="v ${s.ai.vision.set && s.ai.vision.ok === false && !(s.ai.vision.pull && s.ai.vision.pull.active) ? 'bad' : ''}">${!s.ai.vision.set ? 'Not set up' : s.ai.vision.pull && s.ai.vision.pull.active ? 'Downloading, ' + s.ai.vision.pull.percent + '%' : s.ai.vision.ok === false ? esc(s.ai.vision.error) : s.ai.vision.ok ? (s.ai.vision.gpu != null && s.ai.vision.gpu < 50 ? 'Slow, not on the GPU' : 'Working') : 'Not used yet'}</span>${s.vision && p ? `<div class="note">Last look: ${esc(s.vision.reason || s.vision.status)}</div>` : ''}</div>`;
      const bk = JSON.stringify([s.parts.map((x) => [x.name, x.skipped, x.now]), s.dots.length, p ? s.pos : 0, s.printer.bed, s.printer.bedAt]);
      if (bk !== lastBed && !$('#bed:focus-within')) {
        lastBed = bk; const left = s.parts.filter((x) => !x.skipped).length;
        $('#bed').innerHTML = `<h2>Bed</h2>${bedMap(s.parts, s.dots, p ? s.pos : null, left > 1)}<p class="note" style="margin:8px 0 0">${s.dots.length ? 'First layer: ' + s.dots.filter((d) => d.a === 'good').length + ' of ' + s.dots.length + ' looks were good. Triangles mark spots that were not. ' : ''}${left > 1 ? 'Select a part to skip it and keep the rest printing.' : ''}</p>${p ? '' : `<div class="row" style="margin-top:8px"><span class="grow note">${s.printer.bed === 'clear' ? 'The bed is clear.' : s.printer.bed === 'object' ? 'On the bed: ' + esc(s.printer.bedReason) : 'The bed has not been checked.'}${s.printer.bedAt ? ' ' + when(s.printer.bedAt) : ''}</span>${s.ai.vision.set ? '<button class="small" data-look>Check the bed</button>' : ''}</div>`}`;
        $$('#bed [data-part]').forEach((e) => { const f = async () => { const n = e.dataset.part; if (await ask('Skip this part?', `<p><b>${esc(n)}</b> is not printed any further. The rest goes on. This cannot be undone.</p>`, 'Skip part', true)) tryIt(async () => { await call('/api/control', { do: 'skip', name: n }); toast('Skipped'); poll(); }); }; e.onclick = f; e.onkeydown = (k) => { if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); f(); } }; });
        const lk = $('[data-look]'); if (lk) lk.onclick = () => tryIt(async () => { await call('/api/bed', {}); poll(); }, lk);
      }
      const ev = s.events.map((e) => `<div class="ev"><time>${clock(e.t)}</time><span>${camTag(e.cam)}<span class="${e.level === 2 || e.k === 'crash' ? 'bad' : e.level ? 'warn' : ''}">${esc(e.text)}</span>${e.detail ? `<span class="note"> ${esc(dot(e.detail))}</span>` : ''}</span></div>`).join('') || '<p class="note">Nothing yet.</p>';
      if (ev !== lastEv) { lastEv = ev; $('#evs').innerHTML = ev; }
    },
  };
}

/* ---------- prints ---------- */
function Prints() {
  $('#main').innerHTML = '<p class="note">Loading…</p>'; let f = 'all', data = null;
  const draw = () => {
    const l = data.prints.filter((p) => f === 'all' || (f === 'keep' ? p.keep : f === 'bad' ? !['completed', 'printing'].includes(p.status) || p.cause : p.alerts));
    $('#main').innerHTML = `<div class="row" style="margin-bottom:14px"><h1>Prints</h1><div class="seg">${[['all', 'All'], ['bad', 'Not finished'], ['alerts', 'With alerts'], ['keep', 'Kept']].map(([k, t]) => `<button data-f="${k}" class="${f === k ? 'on' : ''}">${t}</button>`).join('')}</div><div class="grow"></div><span class="note">${gb(data.usage.bytes)} of ${data.max} GB used, ${gb(data.usage.free)} free on the server</span></div>
    ${l.length ? `<div class="grid">${l.map((p) => { const s = STAT[p.status] || ['', p.status]; return `<button class="pc" data-id="${p.id}">${p.thumb ? `<img class="th" loading="lazy" alt="" src="${media(`/api/media/${p.id}/thumb.jpg`)}">` : `<span class="th">${p.ended ? 'No picture' : 'Printing now'}</span>`}<span class="in"><b>${esc(nice(p.file))}</b><span class="row"><span class="pill ${s[0]}">${esc(s[1])}</span>${p.alerts ? `<span class="pill plain warn">${p.alerts} alert${p.alerts > 1 ? 's' : ''}</span>` : ''}${p.keep ? '<span class="pill plain">Kept</span>' : ''}</span><span class="note">${when(p.started)}${p.duration ? ', ' + dur(p.duration) : ''}${p.material ? ', ' + esc(p.material) : ''}</span></span></button>`; }).join('')}</div>` : `<div class="card"><p class="note" style="margin:6px 0">${f === 'all' ? 'No prints yet. The next one is recorded by itself.' : 'None here.'}</p></div>`}`;
    $$('[data-f]').forEach((b) => { b.onclick = () => { f = b.dataset.f; draw(); }; }); $$('.pc').forEach((b) => { b.onclick = () => go('print', b.dataset.id); });
  };
  tryIt(async () => { data = await call('/api/prints'); if (tab === 'prints') draw(); }); return {};
}

/** One line over time. pts: [[x, y]], tgt: the same for the wanted value */
function line(id, title, pts, o = {}) {
  const v = pts.filter((p) => p[1] != null); if (v.length < 2) return '';
  const x1 = o.x1 || v[v.length - 1][0] || 1, all = v.map((p) => p[1]).concat((o.tgt || []).map((p) => p[1]).filter((x) => x != null)); let a = o.min != null ? o.min : Math.min(...all), b = o.max != null ? o.max : Math.max(...all); if (b - a < (o.span || 1)) { const m = (a + b) / 2, s = (o.span || 1) / 2; a = o.min != null ? o.min : m - s; b = a + (o.span || 1); }
  const X = (x) => (x / x1 * 1000).toFixed(1), Y = (y) => (78 - (y - a) / (b - a) * 74).toFixed(1), step = Math.max(1, Math.floor(v.length / 900)), path = (q) => q.map((p, i) => (i ? 'L' : 'M') + X(p[0]) + ' ' + Y(p[1])).join('');
  charts[id] = { v, x1, f: o.f || ((y) => y.toFixed(1)), unit: o.unit || '' };
  return `<div class="ch" data-ch="${id}"><h4>${title}<span></span></h4><div style="position:relative"><svg viewBox="0 0 1000 80" height="84" preserveAspectRatio="none" aria-hidden="true"><path class="gr" d="M0 4H1000M0 78H1000"/>${o.tgt ? `<path class="tg" d="${path(o.tgt.filter((p, i) => p[1] != null && (i % step === 0 || i === o.tgt.length - 1)))}"/>` : ''}<path class="ln" d="${path(v.filter((p, i) => i % step === 0 || i === v.length - 1))}"/></svg><span class="ax" style="top:4px">${charts[id].f(b)}</span><span class="ax" style="bottom:4px">${charts[id].f(a)}</span><div class="cx" style="top:0;left:0"></div></div></div>`;
}
const charts = {};

function Print(id) {
  let dead = false, vids = [], P = null, t = 0, part = -1, speed = 4, playing = false, raf = 0, len = 1;
  $('#main').innerHTML = '<p class="note">Loading…</p>';
  const seek = (x, force) => {
    t = Math.max(0, Math.min(len, x)); let k = -1; P.parts.forEach((p, i) => { if (t >= p.start - 1) k = i; }); const p = P.parts[k];
    if (k !== part || force) { part = k; vids.forEach((v) => { const has = p && p.cams.includes(v.dataset.v); v.hidden = !has; if (has) { v.src = media(`/api/media/${P.id}/${v.dataset.v}.${k}.mp4`); v.playbackRate = speed; } }); }
    if (p) vids.forEach((v) => { if (!v.hidden) { const want = Math.min(t - p.start, p.length - 0.3); const set = () => { v.currentTime = Math.max(0, want); v.playbackRate = speed; if (playing) v.play().catch(() => {}); }; if (v.readyState) set(); else v.onloadedmetadata = set; } });
    show();
  };
  const show = () => { const s = $('.scrub .pos'); if (!s) return; s.style.left = t / len * 100 + '%'; $('#tm').textContent = clock(t) + ' / ' + clock(len); $$('#chs .graph').forEach((o) => graphAt(o, t, clock)); };
  const loop = () => { if (dead) return; const m = vids.find((v) => !v.hidden); if (playing && m && P.parts[part]) { t = P.parts[part].start + m.currentTime; const o = vids.find((v) => v !== m && !v.hidden); if (o && o.readyState > 1 && Math.abs(o.currentTime - m.currentTime) > 0.4 * speed) o.currentTime = m.currentTime; if (m.ended) { if (P.parts[part + 1]) seek(P.parts[part + 1].start); else play(false); } show(); } raf = requestAnimationFrame(loop); };
  const play = (on) => { playing = on; $('#pl').textContent = on ? 'Pause' : 'Play'; vids.forEach((v) => { if (v.hidden) return; v.playbackRate = speed; on ? v.play().catch(() => {}) : v.pause(); }); };
  tryIt(async () => {
    const [p, rd, ck, rp] = await Promise.all([call('/api/print/' + id), call('/api/print/' + id + '/readings'), call('/api/print/' + id + '/checks'), call('/api/print/' + id + '/replay')]); const graphs = (await loadPens().catch(() => [])).filter((g) => g.prints && g.pens.length), pk = [...new Set(graphs.flatMap((g) => g.pens.map((q) => q.src)))], ser = pk.length ? await call('/api/print/' + id + '/series?keys=' + encodeURIComponent(pk.join(','))) : {}; if (dead) return;
    P = p; len = Math.max(1, p.seconds || 0, rd.length ? rd[rd.length - 1][0] : 0); const s = STAT[p.status] || ['', p.status], vid = p.parts.length && p.ready;
    const worry = [], now = {}; let ri = 0; const F = (rp.risks || []).filter((r) => r.check !== 'camera');
    for (let k = 0; k < 250; k++) { while (ri < F.length && F[ri].t / 1000 <= (k + 1) / 250 * len) { now[F[ri].check] = [F[ri].risk, F[ri].t / 1000]; ri++; } worry.push(Math.max(0, ...Object.values(now).filter((x) => k / 250 * len - x[1] < 240).map((x) => x[0]))); } // each result holds until the next one
    $('#main').innerHTML = `<div class="row" style="margin-bottom:14px"><button data-back>All prints</button><h1 class="grow" style="overflow-wrap:anywhere">${esc(nice(p.file))}</h1><span class="pill ${s[0]}">${esc(s[1])}</span></div>
    <div class="play"><div class="stack">${vid ? `<div class="cams ${p.parts.some((q) => q.cams.includes('nozzle')) ? '' : 'one'}">${['overview', 'nozzle'].filter((k) => p.parts.some((q) => q.cams.includes(k))).map((k) => `<div class="cam"><video data-v="${k}" muted playsinline preload="auto"></video><div class="tag"><b></b>${k === 'overview' ? 'Main' : 'Nozzle'}</div></div>`).join('')}</div>` : `<div class="card note">${p.live ? 'This print is still being recorded. The video is ready when it ends.' : p.videoGone ? 'The video was removed to save space. The report and pictures are still here.' : p.parts.length ? 'The video is being prepared. Come back in a minute.' : 'There is no video of this print.'}</div>`}
      <div class="card"><div class="row"><button class="pri" id="pl" ${vid ? '' : 'disabled'}>Play</button><div class="seg" id="sp">${[1, 4, 16].map((x) => `<button data-s="${x}" class="${x === speed ? 'on' : ''}">${x}×</button>`).join('')}</div><span class="num note" id="tm"></span><div class="grow"></div>${p.timelapse ? `<a href="${media(`/api/media/${p.id}/timelapse.mp4?download`)}">Download timelapse</a>` : ''}</div>
        <div class="scrub" tabindex="0" role="slider" aria-label="Position in the recording" aria-valuemin="0" aria-valuemax="${Math.round(len)}"><svg viewBox="0 0 250 100" preserveAspectRatio="none">${worry.map((r, x) => r < 0.01 ? '' : `<rect x="${x}" width="1.02" y="${100 - r * 100}" height="${r * 100}" fill="${r >= 0.78 ? 'var(--bad)' : r >= 0.38 ? 'var(--warnbg)' : 'var(--accbg)'}"/>`).join('')}</svg>${p.alerts.map((a) => `<div class="mk l${a.level}" style="left:${a.t / len * 100}%" title="${esc(a.title)}"></div>`).join('')}<div class="pos"></div></div><p class="note" style="margin:0">Bars show how worried the checks were.</p>
        <div id="chs">${graphs.map((g, i) => `<div class="graph" data-g="P${i}">${graphHtml('P' + i, g, ser, 0, len, ['0:00', clock(len)])}</div>`).join('')}${PANEL ? '' : '<p class="note" style="margin:8px 0 0">Choose the graphs and their pens in Settings, under Graphs.</p>'}</div></div></div>
      <div class="stack"><div class="card ed"><h2>Your notes</h2><textarea id="nt" rows="3" style="width:100%" placeholder="Anything worth remembering">${esc(p.note)}</textarea><div class="row" style="margin-top:8px"><select id="cs" aria-label="What went wrong">${p.causes.map((c) => `<option value="${c}" ${c === p.cause ? 'selected' : ''}>${c ? 'Problem: ' + c : 'No problem'}</option>`).join('')}</select><label class="row note"><input type="checkbox" class="sw" id="kp" ${p.keep ? 'checked' : ''}>Keep the video</label></div></div>
        <div class="card"><h2>Alerts</h2>${p.alerts.length ? p.alerts.map((a) => `<div style="padding:9px 0;border-top:1px solid var(--line)"><button class="ghost" style="padding:0;color:var(--fg);text-align:left" data-at="${a.t}"><b>${esc(a.title)}</b> <span class="note">at ${clock(a.t)}</span></button> ${camTag(a.cam)}<div class="note">${esc(dot(a.text))} Peak ${Math.round(a.peak * 100)}%.</div>${a.pic ? `<img src="${media(`/api/media/${p.id}/pics/${esc(a.pic)}`)}" loading="lazy" alt="" style="width:100%;border-radius:8px;margin:6px 0">` : ''}<div class="seg ed" data-al="${a.id}"><button data-vd="right" class="${a.verdict === 'right' ? 'on' : ''}">It was right</button><button data-vd="wrong" class="${a.verdict === 'wrong' ? 'on' : ''}">False alarm</button></div></div>`).join('') : '<p class="note" style="margin:0">None.</p>'}</div>
        <div class="card"><h2>With today's settings</h2><div id="rp">${replayText(rp)}</div>${vid ? '<button class="small ed" id="rc" style="margin-top:8px">Look at the video again</button>' : ''}</div>
        <div class="card"><h2>What happened</h2><div class="scroll">${p.events.map((e) => `<button class="ev" data-at="${e.t}"><time>${clock(e.t)}</time><span>${camTag(e.cam)}${esc(e.text)}${e.detail ? `<span class="note"> ${esc(dot(e.detail))}</span>` : ''}</span></button>`).join('')}</div></div></div></div>
    ${p.perf ? report(p, ck) : ''}<div class="row" style="margin-top:16px">${p.log ? `<a class="ed" href="/api/print/${p.id}/log">Klipper's log from the stop</a>` : ''}<button class="small" id="con">Printer console</button><div class="grow"></div>${p.ended ? '<button class="danger small ed" id="del">Delete this print</button>' : ''}</div>`;
    vids = $$('video'); $('[data-back]').onclick = () => go('prints'); $('#pl').onclick = () => play(!playing);
    $$('#sp button').forEach((b) => { b.onclick = () => { speed = +b.dataset.s; $$('#sp button').forEach((x) => x.classList.toggle('on', x === b)); vids.forEach((v) => { v.playbackRate = speed; }); }; });
    const sc = $('.scrub'), at = (e, el) => { const r = el.getBoundingClientRect(); return (e.clientX - r.left) / r.width * len; }; let drag = false;
    sc.onpointerdown = (e) => { drag = true; sc.setPointerCapture(e.pointerId); seek(at(e, sc)); }; sc.onpointermove = (e) => { if (drag) seek(at(e, sc)); }; sc.onpointerup = () => { drag = false; };
    sc.onkeydown = (e) => { const d = { ArrowLeft: -10, ArrowRight: 10, PageDown: -120, PageUp: 120 }[e.key]; if (d) { e.preventDefault(); seek(t + d); } if (e.key === ' ') { e.preventDefault(); play(!playing); } };
    $$('#chs .graph').forEach((c) => { c.onpointermove = (e) => { if (!playing) $$('#chs .graph').forEach((o) => graphAt(o, graphX(c, e), clock)); }; c.onpointerleave = show; c.onclick = (e) => seek(graphX(c, e)); });
    $$('[data-at]').forEach((b) => { b.onclick = () => { seek(+b.dataset.at - 5); scrollTo({ top: 0, behavior: 'smooth' }); }; });
    const save = (b) => tryIt(() => call('/api/print/' + id, b)); $('#nt').onchange = (e) => save({ note: e.target.value }); $('#cs').onchange = (e) => save({ cause: e.target.value }); $('#kp').onchange = (e) => save({ keep: e.target.checked });
    $$('[data-vd]').forEach((b) => { b.onclick = async () => { const w = b.classList.contains('on') ? '' : b.dataset.vd; await save({ alert: b.parentElement.dataset.al, verdict: w }); $$('button', b.parentElement).forEach((x) => x.classList.toggle('on', x.dataset.vd === w)); }; });
    $('#con').onclick = async () => { const l = await tryIt(() => call('/api/print/' + id + '/console')); if (l) ask('Printer console', `<div class="mono">${l.slice(-400).map((x) => new Date(x.time * 1000).toLocaleTimeString() + '  ' + esc(x.message)).join('\n') || 'Nothing saved.'}</div>`); };
    if ($('#del')) $('#del').onclick = async () => { if (await ask('Delete this print?', '<p>The video, pictures and report are removed. This cannot be undone.</p>', 'Delete', true)) tryIt(async () => { await call('/api/print/' + id + '/delete', {}); go('prints'); }); };
    if ($('#rc')) $('#rc').onclick = () => tryIt(async () => { await call('/api/print/' + id + '/replay', {}); $('#rc').disabled = true; const w = async () => { if (dead) return; const j = await call('/api/print/' + id + '/replay').catch(() => null); if (dead) return; if (!j || j.running) { $('#rp').textContent = 'Looking at the video: ' + ((j && j.done) || 0) + '%'; setTimeout(w, 1500); } else { $('#rp').innerHTML = replayText(j); $('#rc').disabled = false; } }; w(); });
    seek(0, true); loop();
  });
  return { stop() { dead = true; cancelAnimationFrame(raf); vids.forEach((v) => { v.removeAttribute('src'); v.load(); }); } };
}
const replayText = (r) => r.error ? `<span class="bad">${esc(r.error)}</span>` : !r.risks || !r.risks.length ? '<span class="note">No results were saved.</span>' : r.hits.filter((h) => h.check !== 'camera').length ? r.hits.filter((h) => h.check !== 'camera').slice(0, 8).map((h) => `<div>${h.level === 2 ? '<b class="bad">Act</b>' : '<b class="warn">Warn</b>'} at ${clock(h.t / 1000)}: ${CK[h.check]} <span class="note">${Math.round(h.risk * 100)}%</span></div>`).join('') : `<span>Nothing would be reported.</span> <span class="note">Highest: ${Object.entries(r.peak).map(([k, v]) => CK[k] + ' ' + Math.round(v * 100) + '%').join(', ')}</span>`;

function report(p, ck) {
  const q = p.perf, mm = (v) => v == null ? '–' : v.toFixed(3) + ' mm', kv = (rows) => `<table class="kv">${rows.filter((r) => r && r[1] != null && r[1] !== '').map((r) => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('')}</table>`;
  const g = q.gantry, m = q.mesh, T = q.time, E = q.electronics, corner = { stepper_z: 'Z', stepper_z1: 'Z1', stepper_z2: 'Z2', stepper_z3: 'Z3' };
  const heat = (h, n) => h ? `<div class="card"><h2>${n}</h2>${kv([['Target', h.target + ' °C'], ['Held within', h.std == null ? null : '±' + Math.max(0.1, h.std).toFixed(1) + ' °C'], ['Lowest and highest', h.low == null ? null : (h.target + h.low).toFixed(1) + ' / ' + (h.target + h.high).toFixed(1) + ' °C'], ['Time out of range', h.outside ? dur(h.outside) : 'None'], ['Heating up', h.heatUp ? h.heatUp.from + ' to ' + h.heatUp.to + ' °C in ' + dur(h.heatUp.seconds) : null], ['Overshoot', h.overshoot == null ? null : h.overshoot + ' °C'], ['Average power', h.power == null ? null : h.power + '%']])}</div>` : '';
  const top = m ? Math.max(Math.abs(m.min), Math.abs(m.max), 0.05) : 1;
  const l1 = ck.filter((r) => r.k === 'layer1' && r.adhesion !== 'unclear');
  return `<h1 style="margin:26px 0 12px">Print performance</h1><div class="perf"><div class="card" style="grid-column:1/-1"><h2>Findings</h2>${q.notes.map((n) => `<div class="find"><i class="${n.good === true ? 'g' : n.good === false ? 'b' : ''}">${n.good === true ? '✓' : n.good === false ? '!' : 'i'}</i><span>${esc(n.text)}</span></div>`).join('') || '<p class="note">Not enough was recorded.</p>'}</div>
  <div class="card"><h2>Time</h2>${kv([['Printing', dur(T.printing)], ['Slicer estimate', T.estimate ? dur(T.estimate) : null], ['Before the first plastic', T.prep ? dur(T.prep) : null], ['Heat soak', T.soak ? T.soak.minutes + ' min' : null], ['Paused', T.pauses ? T.pauses + '×, ' + dur(T.paused) : 'Never'], ['Average layer', q.layers.average ? dur(q.layers.average) : null], ['Longest layer', q.layers.longest ? dur(q.layers.longest[1]) + ' (layer ' + q.layers.longest[0] + ')' : null], ['Filament', q.filament.usedM != null ? q.filament.usedM + ' m' + (q.filament.planM ? ' of ' + q.filament.planM + ' m' : '') : null]])}</div>
  ${g ? `<div class="card"><h2>Gantry leveling</h2>${kv([['Before', mm(g.before)], ['After', mm(g.after)], ['Wanted', mm(g.tolerance)], ['Passes', g.passes], ['Time', g.seconds ? dur(g.seconds) : null], ['Probe repeats within', q.probe ? mm(q.probe.avg) : null], ['Worst probe point', q.probe ? mm(q.probe.worst) : null]])}<div class="wide" style="margin-top:8px"><table class="list"><tr><th>Pass</th><th>Range</th>${Object.keys(g.list[0].adjust || {}).map((k) => `<th>${corner[k] || esc(k)}</th>`).join('')}</tr>${g.list.map((x, i) => `<tr class="num"><td>${i + 1}</td><td>${x.range.toFixed(3)}</td>${Object.values(x.adjust || {}).map((v) => `<td>${v > 0 ? '+' : ''}${v.toFixed(3)}</td>`).join('')}</tr>`).join('')}</table></div></div>` : ''}
  ${m ? `<div class="card"><h2>Bed mesh</h2><div class="mesh" style="grid-template-columns:repeat(${m.nx},1fr)">${m.matrix.slice().reverse().map((r) => r.map((v) => `<div title="${v.toFixed(3)} mm" style="background:color-mix(in srgb,var(${v >= 0 ? '--accbg' : '--neg'}) ${Math.round(Math.abs(v) / top * 70)}%,var(--mid))">${m.nx <= 7 ? v.toFixed(2) : ''}</div>`).join('')).join('')}</div><p class="note" style="margin:6px 0">Front of the bed is at the bottom. Teal is high, orange is low, in mm.</p>${kv([['Range', mm(m.range)], ['Low and high', m.min.toFixed(3) + ' / ' + m.max.toFixed(3) + ' mm'], ['Tilt left to right', mm(m.tiltX)], ['Tilt front to back', mm(m.tiltY)], ['Points', m.nx + ' × ' + m.ny], ['Time', m.seconds ? dur(m.seconds) : null]])}</div>` : ''}
  ${heat(q.heat.extruder, 'Hotend')}${heat(q.heat.heater_bed, 'Bed')}
  ${Object.keys(q.sensors).length ? `<div class="card"><h2>Other temperatures</h2>${kv(Object.entries(q.sensors).map(([k, s]) => [esc(k), s.low + ' to ' + s.high + ' °C']))}</div>` : ''}
  <div class="card"><h2>Motion</h2>${kv([['Average speed', q.motion.avgSpeed ? q.motion.avgSpeed + ' mm/s' : null], ['Top speed', q.motion.maxSpeed ? q.motion.maxSpeed + ' mm/s' : null], ['Average flow', q.motion.avgFlow != null ? q.motion.avgFlow + ' mm³/s' : null], ['Top flow', q.motion.maxFlow ? q.motion.maxFlow + ' mm³/s' : null], ['Pressure advance', q.motion.pressureAdvance], ['Z offset', q.motion.zOffset != null ? q.motion.zOffset + ' mm' : null], ['Motion stalls', q.motion.stalls]])}</div>
  <div class="card"><h2>Electronics</h2>${kv(Object.entries(E.link).map(([k, l]) => [esc(k.replace('canbus_stats ', 'CAN ')), l.retries != null ? l.retries.toLocaleString() + ' retries, ' + l.errors + ' errors' : (l.retransmit || 0) + ' resent, ' + (l.invalid || 0) + ' bad bytes']).concat([['Computer load', E.load.max != null ? E.load.avg + ' average, ' + E.load.max + ' peak' : null], ['Least free memory', E.memFreeMB ? E.memFreeMB + ' MB' : null], ['Driver faults', Object.keys(E.drivers).length ? Object.keys(E.drivers).map(esc).join(', ') : 'None']]))}</div>
  ${l1.length ? `<div class="card"><h2>First layer</h2>${bedMap([], l1.map((r) => ({ x: r.x, y: r.y, a: r.adhesion })), null)}<p class="note" style="margin:8px 0 0">${l1.filter((r) => r.adhesion === 'good').length} of ${l1.length} looks were good. Triangles mark gaps, lifting or plastic that did not stick.</p></div>` : ''}</div>`;
}

/* ---------- trends ---------- */
function Trends() {
  $('#main').innerHTML = '<p class="note">Loading…</p>';
  tryIt(async () => {
    const d = await call('/api/stats'); if (tab !== 'trends') return; const n = d.good + d.bad, T = d.trend;
    const small = (k, t, unit, f, lo) => { const v = T.map((x, i) => [i, x[k]]).filter((x) => x[1] != null); return v.length > 1 ? `<div class="card">${line('t' + k, t, v, { min: lo, x1: Math.max(1, T.length - 1), unit, f, span: { gantry: 0.5, probe: 0.01, mesh: 0.1, hotend: 0.5, bed: 0.3 }[k] })}</div>` : ''; };
    $('#main').innerHTML = `<div class="row" style="margin-bottom:14px"><h1>Trends</h1></div><div class="card"><div class="facts" style="margin:0"><div><span>Success rate</span><b>${n ? Math.round(d.good / n * 100) + '%' : '–'}</b></div><div><span>Finished</span><b>${d.good}</b></div><div><span>Failed</span><b>${d.bad}</b></div><div><span>Cancelled by you</span><b>${d.cancelled}</b></div><div><span>Printing time</span><b>${dur(d.seconds)}</b></div><div><span>Filament</span><b>${d.meters} <small>m</small></b></div></div></div>
    <div class="perf" style="margin-top:14px">${small('gantry', 'Gantry out of level before leveling', ' mm', (y) => y.toFixed(2), 0)}${small('probe', 'Probe repeats within', ' mm', (y) => y.toFixed(4), 0)}${small('mesh', 'Bed mesh range', ' mm', (y) => y.toFixed(3), 0)}${small('hotend', 'Hotend temperature swing', ' °C', (y) => y.toFixed(2), 0)}${small('bed', 'Bed temperature swing', ' °C', (y) => y.toFixed(2), 0)}
    <div class="card"><h2>By material</h2>${Object.keys(d.by).length ? `<table class="kv">${Object.entries(d.by).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.good} of ${v.good + v.bad} finished</td></tr>`).join('')}</table>` : '<p class="note">Nothing yet.</p>'}</div>
    <div class="card"><h2>What went wrong</h2>${Object.keys(d.causes).length ? `<table class="kv">${Object.entries(d.causes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v}</td></tr>`).join('')}</table>` : '<p class="note">Nothing yet. You can name the problem on a print\'s page.</p>'}</div>
    <div class="card"><h2>How good the alerts are</h2>${Object.keys(d.checks).length ? `<table class="kv">${Object.entries(d.checks).map(([k, v]) => `<tr><td>${CK[k]}${v.hint ? `<br><span class="note">${esc(v.hint)}</span>` : ''}</td><td>${v.right} right, ${v.wrong} false</td></tr>`).join('')}</table>` : '<p class="note">Mark alerts as right or false on a print\'s page and the score shows here.</p>'}<p class="ed" style="margin:10px 0 0"><a href="/api/dataset.tar">Download the marked pictures</a></p></div></div>
    ${T.length ? `<div class="card wide" style="margin-top:14px"><h2>Every print</h2><table class="list"><tr><th>Print</th><th>Started</th><th>Gantry before</th><th>Passes</th><th>Probe</th><th>Mesh</th><th>Hotend ±</th><th>Bed ±</th><th>Prep</th></tr>${T.slice().reverse().map((x) => `<tr class="num"><td class="w"><a href="#" data-p="${x.id}">${esc(nice(x.file))}</a></td><td>${when(x.t)}</td><td>${x.gantry != null ? x.gantry.toFixed(2) : '–'}</td><td>${x.passes || '–'}</td><td>${x.probe != null ? x.probe.toFixed(4) : '–'}</td><td>${x.mesh != null ? x.mesh.toFixed(3) : '–'}</td><td>${x.hotend != null ? x.hotend.toFixed(2) : '–'}</td><td>${x.bed != null ? x.bed.toFixed(2) : '–'}</td><td>${x.prep ? dur(x.prep) : '–'}</td></tr>`).join('')}</table></div>` : ''}`;
    $$('[data-p]').forEach((a) => { a.onclick = (e) => { e.preventDefault(); go('print', a.dataset.p); }; });
    $$('.ch').forEach((c) => { const k = c.dataset.ch, C = charts[k], put = (i) => { const x = T[Math.round(i)]; $('h4 span', c).textContent = C.f(C.v.reduce((a, b) => Math.abs(b[0] - i) < Math.abs(a[0] - i) ? b : a)[1]) + C.unit; $('.cx', c).style.left = i / C.x1 * 100 + '%'; c.title = x ? nice(x.file) + ', ' + when(x.t) : ''; }; put(C.v[C.v.length - 1][0]); c.onpointermove = (e) => { const r = c.getBoundingClientRect(); put(Math.max(0, Math.min(C.x1, Math.round((e.clientX - r.left) / r.width * C.x1)))); }; });
  }); return {};
}

/* ---------- settings ---------- */
let sec = 'printer';
// all read pictures, answer without long thinking first, and fit a Jetson with 8 GB
const GOOD = [['qwen3-vl:4b-instruct', '3.3 GB', 'Best place to start', 'The best balance of accuracy and speed for this job.'],
  ['qwen3-vl:2b-instruct', '1.9 GB', 'Smallest', 'Quicker, and leaves room for other models on the Jetson. Misses more.'],
  ['qwen2.5vl:3b', '3.2 GB', '', 'An older version of the first one. Try it if that one does not run.'],
  ['gemma3:4b', '3.3 GB', '', 'From Google. Worth a try if the others keep getting the same thing wrong.']];
function Settings() {
  let D = null, C = null, sc = {}, dirty = false, found = null, models = null, have = null, phones = null, secu = null, gi = 0, prev = null, tryT = 0;
  $('#main').innerHTML = '<p class="note">Loading…</p>';
  const get = (p) => p.split('.').reduce((o, k) => o[k], C), put = (p, v) => { const k = p.split('.'), l = k.pop(); k.reduce((o, x) => o[x], C)[l] = v; dirty = true; bar(); };
  const row = (t, d, c, cls) => `<div class="set ${cls || ''}"><div><b>${t}</b>${d ? `<span class="d">${d}</span>` : ''}</div><div class="c">${c}</div></div>`;
  const inp = (p, type = 'text', ph = '', x = '') => `<input type="${type}" data-p="${p}" value="${esc(get(p))}" placeholder="${esc(ph)}" ${x} aria-label="${esc(p)}">`;
  const sw = (p) => `<input type="checkbox" class="sw" data-p="${p}" ${get(p) ? 'checked' : ''} aria-label="${esc(p)}">`;
  const sel = (p, o) => `<select data-p="${p}" aria-label="${esc(p)}">${o.map(([v, t]) => `<option value="${esc(v)}" ${String(get(p)) === String(v) ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
  const key = (n, ph) => `<input type="password" data-k="${n}" autocomplete="off" placeholder="${D.secrets[n] ? 'Saved. Type to replace' : ph}" value="${esc(sc[n] || '')}" aria-label="${esc(ph)}">${D.secrets[n] ? `<button class="small" data-kx="${n}">Remove</button>` : ''}`;
  const pages = {
    printer: ['Printer and cameras', () => `<div class="card"><h2>Printer</h2>${row('Address', 'Moonraker on your network, usually port 7125', inp('printer.url', 'url', 'http://192.168.1.50:7125'))}${row('Name', '', inp('printer.name'))}${row('API key', 'Only if Moonraker does not trust this server', key('moonrakerKey', 'Not needed for most'))}${row('Bed size', 'Millimeters. X is left to right, Y is front to back.', '<label class="xy">X ' + inp('printer.bedX', 'number') + '</label><label class="xy">Y ' + inp('printer.bedY', 'number') + '</label>')}<div class="row" style="margin-top:8px"><button class="pri" data-find>Connect and find cameras</button><span class="note" id="fr"></span></div></div>
      <div class="card" style="margin-top:14px"><h2>Cameras</h2>${['overview', 'nozzle'].map((k) => { const cur = C.cameras[k]; return row(k === 'overview' ? 'Main camera' : 'Nozzle camera', k === 'overview' ? 'Sees the whole bed. Used for failed prints.' : 'Sees the nozzle. Used for the first layer, run-out and blobs.', `${found ? `<select data-cam="${k}"><option value="">None</option>${found.cams.map((c, i) => `<option value="${i}" ${c.stream === cur.stream && cur.stream ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>` : `<span class="note">${esc(cur.name || cur.stream || 'Not chosen. Press Connect first.')}</span>`}`) + `<details style="margin:0 0 10px"><summary class="note">Address and direction</summary>${row('Stream', 'Can start with / for the printer itself', inp('cameras.' + k + '.stream', 'text', '/webcam/?action=stream'))}${row('Single picture', '', inp('cameras.' + k + '.snapshot', 'text', '/webcam/?action=snapshot'))}${row('Turn', '', sel('cameras.' + k + '.rotate', [[0, 'Upright'], [90, '90°'], [180, '180°'], [270, '270°']]))}${row('Mirror', '', '<span class="note">Sideways</span>' + sw('cameras.' + k + '.flipH') + '<span class="note">Up and down</span>' + sw('cameras.' + k + '.flipV'))}</details>`; }).join('')}</div>
      ${C.cameras.overview.stream || C.cameras.overview.snapshot ? `<div class="card" style="margin-top:14px"><h2>Where the bed is in the picture</h2><p class="note">Lets an alert point at the part that failed. Select the bed's corners in this order: front left, front right, back right, back left.</p><div id="pickc"><button data-corners>${C.cameras.corners ? 'Change the corners' : 'Mark the corners'}</button> <span class="note">${C.cameras.corners ? 'Done.' : 'Not set.'}</span></div></div>` : ''}
      ${C.cameras.nozzle.stream || C.cameras.nozzle.snapshot ? `<div class="card" style="margin-top:14px"><h2>Normal nozzle view</h2><p class="note">VoronCAM compares the framed area with this picture. A blob, or a camera that was knocked, no longer matches. Drag a frame around the nozzle, leaving out the print below it.${D.hasRef ? '' : ' If you do not save one, the first good print sets it.'}</p><div id="pickn">${D.hasRef ? '<button data-roi>Change the frame</button> ' : ''}<button data-ref>Save the view now</button></div></div>` : ''}`],
    ai: ['AI', () => `<div class="card"><h2>Detector</h2>${row('Address', 'Finds spaghetti and similar failures. Runs next to VoronCAM.', inp('ai.detectorUrl', 'url'))}${row('Look every', 'Seconds', inp('ai.fastEvery', 'number'))}<div class="row"><button class="small" data-test="detector">Test on the main camera</button><span class="note" data-r="detector"></span></div></div>
      <div class="card" style="margin-top:14px"><h2>Vision AI on the Jetson</h2><p class="note">Gives the second opinion on failures, and reads the first layer, filament flow and bed. Works with Ollama (port 11434) and llama.cpp.</p>${row('Address', '', inp('ai.visionUrl', 'url', 'http://192.168.1.60:11434'))}${row('Model', 'It must be able to read pictures. If Ollama does not have it yet, it is downloaded when you save.', models ? sel('ai.visionModel', (models.includes(C.ai.visionModel) ? [] : [[C.ai.visionModel, C.ai.visionModel + ' (will be downloaded)']]).concat(models.map((m) => [m, m]))) : inp('ai.visionModel', 'text', '', 'list="mods"') + '<datalist id="mods">' + GOOD.map((g) => `<option value="${g[0]}">`).join('') + '</datalist><button class="small" data-models>List</button>')}<div id="pull"></div><div class="sub"><b>Recommended models</b><span class="note">For a Jetson with 8 GB. Sizes are the download; running needs a little more memory.</span></div>${GOOD.map(([m, size, tag, d]) => { const on = C.ai.visionModel === m, is = have && have.includes(m); return `<div class="set mod"><div><b class="mono">${m}</b>${tag ? ` <span class="pill plain acc">${tag}</span>` : ''}${is ? ' <span class="pill plain ok">On the Jetson</span>' : ''}<span class="d">${size}. ${d}</span></div><div class="c">${on ? '<span class="pill acc">In use</span>' : `<button class="small" data-use="${m}">${is || !C.ai.visionUrl ? 'Use' : 'Download and use'}</button>`}</div></div>`; }).join('')}${row('Key', 'Only if the server asks for one', key('aiKey', 'Not needed for Ollama'))}${row('Routine look every', 'Seconds. When the detector sees something, it looks right away.', inp('ai.visionEvery', 'number'))}<div class="row"><button class="small" data-try="vision">Test main camera</button><button class="small" data-try="nozzle">Test nozzle camera</button></div><div id="try"></div></div>`],
    checks: ['Checks', () => `<div class="card"><h2>What to watch</h2>${[['failure', 'Failed prints', 'Main camera: spaghetti, parts that came off, layer shifts'], ['firstLayer', 'First layer', 'Nozzle camera, through layer 1'], ['runout', 'Filament run-out', 'A filament sensor if the printer has one, and the nozzle camera'], ['nozzle', 'Nozzle blob or knocked camera', 'Compares the nozzle camera with its normal view'], ['camera', 'Camera problems', 'Dark, blurry, frozen or missing picture. Alerts only.'], ['bed', 'Something on the bed', 'After a print, until the bed is clear. Alerts only.']].map(([k, t, d]) => row(t, d, (['camera', 'bed'].includes(k) ? '' : sel('checks.' + k + '.sens', [[0.7, 'Relaxed'], [1, 'Normal'], [1.3, 'Strict']]) + sel('checks.' + k + '.alertOnly', [['false', 'May act'], ['true', 'Alerts only']])) + sw('checks.' + k + '.on'))).join('')}</div>`],
    actions: ['Actions', () => { const o = [['off', 'Do nothing'], ['alert', 'Alert me'], ['pause_after', 'Alert me, then pause if I don\'t answer'], ['pause', 'Pause right away and alert me']]; return `<div class="card"><h2>What to do</h2>${row('May control the printer', 'Off means alerts only, whatever is chosen below', sw('policy.armed'), 'sw1')}${row('Looks like it is going wrong', 'The yellow line', sel('policy.warn', o))}${row('Has really gone wrong', 'The red line. The detector and the vision AI must agree, or one must be very sure.', sel('policy.act', o))}${row('Time to answer', 'Minutes before it pauses', inp('policy.graceMin', 'number', '', 'step="0.5"'))}${row('Quiet after "It\'s fine"', 'Minutes', inp('policy.snoozeMin', 'number'))}${row('When filament runs out', found && found.macros.length ? 'A filament macro usually retracts and parks for you' : 'PAUSE, or the name of your filament change macro', found && found.macros.length ? sel('printer.runoutMacro', [['PAUSE', 'PAUSE']].concat(found.macros.map((m) => [m, m]))) : inp('printer.runoutMacro'))}</div>`; }],
    alerts: ['Alerts', () => `<div class="card"><h2>General</h2>${row('Address of this page', 'The https address you use from outside. Alerts use it for pictures and links.', inp('notify.publicUrl', 'url', 'https://voroncam.example.com'))}${row('Send', '', sel('notify.level', [['warn', 'Warnings and failures'], ['act', 'Only when it is really bad']]))}${row('Tell me when a print is done', '', sw('notify.finished'), 'sw1')}<button class="small" data-test="alert">Send a test</button> <span class="note" data-r="alert"></span></div>
      <div class="card" style="margin-top:14px"><h2>Home Assistant</h2><p class="note">Alerts arrive in the Home Assistant app. Their buttons work from anywhere, even if this page is not reachable.</p>${row('Address', '', inp('notify.haUrl', 'url', 'http://192.168.1.20:8123'))}${row('Long-lived token', 'From your profile page in Home Assistant, under Security', key('haToken', 'Token'))}${row('Phone', '', phones ? sel('notify.haService', [['', 'None']].concat(phones.map((m) => [m, m.replace('mobile_app_', '')]))) : `<span class="note">${esc(C.notify.haService.replace('mobile_app_', '') || 'Not chosen')}</span><button class="small" data-phones>List phones</button>`)}${row('Sensors in Home Assistant', 'Status, progress, risk, problem and bed, for automations and dashboards', sw('notify.haSensors'), 'sw1')}</div>
      <div class="card" style="margin-top:14px"><h2>ntfy</h2>${row('Server', '', inp('notify.ntfyUrl', 'url'))}${row('Topic', 'On the public server anyone who knows the topic can read it, so make it hard to guess', inp('notify.ntfyTopic'))}${row('Token', 'Only for a protected topic', key('ntfyToken', 'Token'))}</div>`],
    record: ['Recording', () => `<div class="card"><h2>Recording</h2>${row('Record prints', '', sw('record.on'), 'sw1')}${row('Record the nozzle camera too', '', sw('record.nozzle'), 'sw1')}${row('Pictures per second', 'Starts with the next print', sel('record.fps', [[1, '1'], [2, '2'], [4, '4'], [8, '8']]))}${row('Quality', '', sel('record.crf', [[23, 'High'], [27, 'Normal'], [31, 'Small files']]))}${row('Timelapse length', 'Seconds', inp('record.timelapseSec', 'number'))}${row('Use at most', 'GB. The oldest videos go first; kept prints stay.', inp('record.maxGB', 'number'))}${row('Remove videos after', 'Days. Reports and pictures stay.', inp('record.days', 'number'))}<p class="note">Now: ${gb(D.usage.bytes)} in ${D.usage.prints} prints, ${gb(D.usage.free)} free.</p></div>`],
    security: ['Security', () => secu ? `<div class="card"><h2>Passkeys</h2><p class="note">Sign in with Face ID, a fingerprint or your password manager. A passkey works only at the address where you made it, so make it at the address you use from outside.</p>${secu.passkeys.map((p) => row(esc(p.name), esc(p.host) + ', ' + (p.used ? 'used ' + when(p.used) : 'not used yet'), `<button class="small danger" data-pkx="${esc(p.id)}">Remove</button>`)).join('')}<button class="${secu.passkeys.length ? '' : 'pri'}" data-pkn>Add a passkey</button>${secu.you.https ? '' : ' <span class="note">Needs https: open VoronCAM at its https address first.</span>'}
        ${row('Only passkeys from outside', 'Passwords then work only on your home network', `<input type="checkbox" class="sw" data-pr ${secu.passkeyRemote ? 'checked' : ''} ${secu.passkeys.length ? '' : 'disabled'} aria-label="Only passkeys from outside">`, 'sw1')}<p class="note">VoronCAM sees you at ${esc(secu.you.ip)}, ${secu.you.remote ? 'from outside' : 'on your home network'}.${secu.you.remote ? '' : ' If you are not at home right now, your proxy is not passing on addresses. See the guide.'}</p></div>
      <div class="card" style="margin-top:14px"><h2>Touch panels</h2><p class="note">A link for a wall panel or kiosk, such as the dashboard next to the printer. It works on your home network only. It can watch, pause and answer alerts, but not change settings.</p>${secu.panels.map((p) => row(esc(p.name), p.used ? 'last used ' + when(p.used) : 'not used yet', `<button class="small danger" data-panx="${p.id}">Remove</button>`)).join('')}<button data-pan>Make a panel link</button></div>
      <div class="card" style="margin-top:14px"><h2>Password</h2>${row('New password', '12 characters or more. Signs out your other devices.', '<input type="password" id="np" autocomplete="new-password" aria-label="New password"><button data-npw>Change</button>')}</div>
      <div class="card" style="margin-top:14px"><h2>Signed in</h2>${secu.sessions.map((s) => row(s.me ? 'This device' : esc(agent(s.agent)), esc(s.ip) + ', ' + s.how + ', last seen ' + when(s.seen), s.me ? '' : `<button class="small" data-end="${s.id}">Sign out</button>`)).join('')}${secu.sessions.length > 1 ? '<button data-end="others">Sign out all others</button>' : ''}</div>
      <div class="card" style="margin-top:14px"><h2>Sign-in history</h2><div class="scroll">${secu.events.map((e) => `<div class="ev" style="grid-template-columns:120px 1fr"><time>${when(e.t)}</time><span class="${e.bad ? 'bad' : ''}">${esc(e.what)} <span class="note">${esc(e.ip)}</span></span></div>`).join('')}</div></div>` : '<p class="note">Loading…</p>'],
    graphs: ['Graphs', () => {
      const opt = (src) => { const by = {}; for (const [k, p] of Object.entries(penCat)) (by[p.group] = by[p.group] || []).push([k, p]); if (src && !penCat[src]) by['Chosen, not reported now'] = [[src, penInfo(src)]]; return Object.entries(by).map(([g, l]) => `<optgroup label="${esc(g)}">${l.map(([k, p]) => `<option value="${esc(k)}" ${k === src ? 'selected' : ''}>${esc(p.name)}${p.unit && p.unit !== 'layer' ? ' (' + esc(p.unit) + ')' : ''}</option>`).join('')}</optgroup>`).join(''); };
      const g = C.graphs[gi] || C.graphs[gi = 0];
      return `<div class="card"><h2>Your graphs</h2><div class="row" id="gtabs">${C.graphs.map((x, i) => `<button data-gi="${i}" class="${i === gi ? 'pri' : ''}">${esc(x.name)}</button>`).join('')}${C.graphs.length < 16 ? '<button class="ghost" data-gadd>+ New graph</button>' : ''}</div></div>
      ${g ? `<div class="card" style="margin-top:14px"><h2>${esc(g.name)}</h2><div id="gprev"></div><p class="note" style="margin:4px 0 8px">A live preview with your changes.</p>
        <div class="pens"><b class="sub2">Pens</b>${g.pens.map((p, i) => `<div class="penrow"><i class="sw2" style="background:var(--p${p.color})"></i><select data-pen="${i}" data-f="src" aria-label="What pen ${i + 1} shows">${opt(p.src)}</select><select data-pen="${i}" data-f="color" aria-label="Color of pen ${i + 1}">${PENC.map((n, c) => `<option value="${c}" ${c === p.color ? 'selected' : ''}>${n}</option>`).join('')}</select><select data-pen="${i}" data-f="style" aria-label="Line of pen ${i + 1}">${[['line', 'Line'], ['bold', 'Bold'], ['dash', 'Dashed']].map(([v, n]) => `<option value="${v}" ${v === p.style ? 'selected' : ''}>${n}</option>`).join('')}</select><button class="small danger" data-pdel="${i}" aria-label="Remove pen ${i + 1}">Remove</button></div>`).join('') || '<p class="note">No pens yet.</p>'}${g.pens.length < 8 ? '<button data-padd>+ Add a pen</button>' : ''}<p class="note">Pens with different units get their own strip, one under the other, so every scale can be read.</p>
        <details><summary class="note">Add any other Klipper value</summary><div class="row" style="padding:6px 0 10px"><input type="text" id="kobj" placeholder="toolhead" aria-label="Klipper object" style="width:170px"><input type="text" id="kfld" placeholder="max_accel" aria-label="Field" style="width:170px"><button data-kadd>Add</button></div><p class="note">The object and field as Klipper names them. Use a dot to go deeper, for example <span class="mono">live_position.2</span> in <span class="mono">motion_report</span>. It is recorded from the moment you save.</p></details></div>
        ${row('Name', '', `<input type="text" data-gf="name" maxlength="40" value="${esc(g.name)}">`)}${row('Show on the Live page', '', `<input type="checkbox" class="sw" data-gf="live" ${g.live ? 'checked' : ''}>`, 'sw1')}${row('Show with recorded prints', '', `<input type="checkbox" class="sw" data-gf="prints" ${g.prints ? 'checked' : ''}>`, 'sw1')}${row('Time shown live', '', `<select data-gf="minutes">${[[5, '5 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours']].map(([v, n]) => `<option value="${v}" ${v === g.minutes ? 'selected' : ''}>${n}</option>`).join('')}</select>`)}${row('Scale', 'Leave empty to fit by itself. Applies to the first strip.', `<label class="xy">Lowest <input type="number" step="any" data-gf="min" value="${g.min == null ? '' : g.min}"></label><label class="xy">Highest <input type="number" step="any" data-gf="max" value="${g.max == null ? '' : g.max}"></label>`)}${row('Height', '', `<select data-gf="size">${[[1, 'Low'], [2, 'Medium'], [3, 'High']].map(([v, n]) => `<option value="${v}" ${v === g.size ? 'selected' : ''}>${n}</option>`).join('')}</select>`)}
        <div class="row" style="margin-top:10px"><button class="small" data-gmove="-1" ${gi ? '' : 'disabled'}>Move earlier</button><button class="small" data-gmove="1" ${gi < C.graphs.length - 1 ? '' : 'disabled'}>Move later</button><div class="grow"></div><button class="small danger" data-gdel>Delete graph</button></div></div>` : '<p class="note">No graphs yet.</p>'}`; }],
    about: ['About', () => `<div class="card" style="text-align:center"><img src="/logo.svg" alt="" width="96"><h1 style="margin:6px 0 2px">VoronCAM</h1><p class="note">Version ${esc((S && S.version) || '')}${S && S.update ? '. Version ' + esc(S.update) + ' is out: redeploy the app to update.' : ''}</p>${row('Look for updates', 'Asks GitHub twice a day', sw('updates.check'), 'sw1')}</div><div class="card" style="margin-top:14px"><h2>App log</h2><div class="mono scroll">${D.log.map((l) => new Date(l.t).toLocaleTimeString() + '  ' + esc(l.m)).join('\n')}</div></div>`],
  };
  const agent = (a) => (/iPhone|iPad|Android|Macintosh|Windows|Linux/.exec(a) || ['A device'])[0].replace('Macintosh', 'Mac');
  const bar = () => { const b = $('#sb'); if (b) b.hidden = !dirty; };
  async function save(quiet) { const r = await call('/api/settings', Object.assign({ cfg: Object.assign({}, C, { security: undefined }) }, Object.values(sc).some(Boolean) ? { secrets: sc } : {})); D.cfg = r.cfg; D.secrets = r.secrets; C = JSON.parse(JSON.stringify(r.cfg)); sc = {}; dirty = false; bedSize = [C.printer.bedX, C.printer.bedY]; if (!quiet) toast('Saved'); }
  async function loadSec() { secu = await call('/api/security'); if (sec === 'security') draw(); }
  function draw() {
    if (!$('#main')) return;
    $('#main').innerHTML = `<div class="setup"><div class="side">${Object.entries(pages).map(([k, v]) => `<button data-s="${k}" class="${k === sec ? 'on' : ''}">${v[0]}</button>`).join('')}</div><div class="pane">${pages[sec][1]()}<div class="savebar" id="sb" ${dirty ? '' : 'hidden'}><span class="grow">Not saved yet</span><button data-undo>Undo</button><button class="pri" data-save>Save</button></div></div></div>`;
    const sd = $('.side'), so = $('.side .on'); if (sd.scrollWidth > sd.clientWidth) sd.scrollLeft = so.offsetLeft - 60;
    $$('[data-s]').forEach((b) => { b.onclick = () => { sec = b.dataset.s; draw(); if (sec === 'security') tryIt(loadSec); if (sec === 'graphs') tryIt(async () => { await loadPens(); if (sec === 'graphs') draw(); }); }; });
    if (prev) { prev.stop(); prev = null; }
    if (sec === 'graphs' && C.graphs[gi]) {
      const g = C.graphs[gi], ch = (re) => { dirty = true; bar(); if (re) draw(); else prev.set([C.graphs[gi]]); };
      prev = liveGraphs(true); prev.set([g]);
      $$('[data-gf]').forEach((e) => { const f = e.dataset.gf; e.onchange = () => { g[f] = e.type === 'checkbox' ? e.checked : e.type === 'number' ? (e.value === '' ? null : Number(e.value)) : f === 'name' ? e.value : Number(e.value); ch(f === 'name'); }; });
      $$('[data-pen]').forEach((e) => { e.onchange = () => { const p = g.pens[+e.dataset.pen], f = e.dataset.f; p[f] = f === 'color' ? +e.value : e.value; if (f === 'color') $('.sw2', e.parentElement).style.background = 'var(--p' + p.color + ')'; ch(); }; });
      $$('[data-pdel]').forEach((b) => { b.onclick = () => { g.pens.splice(+b.dataset.pdel, 1); ch(true); }; });
      const free = () => { for (let i = 0; i < 6; i++) if (!g.pens.some((p) => p.color === i)) return i; return 6; };
      const pa = $('[data-padd]'); if (pa) pa.onclick = () => { const k = Object.keys(penCat), u = g.pens.length && penInfo(g.pens[0].src).unit; const src = k.find((x) => !g.pens.some((p) => p.src === x) && (!u || penCat[x].unit === u)) || k.find((x) => !g.pens.some((p) => p.src === x)) || 't:extruder'; g.pens.push({ src, color: free(), style: 'line' }); ch(true); };
      $('[data-kadd]').onclick = () => { const o = $('#kobj').value.trim(), f = $('#kfld').value.trim(); if (!/^[A-Za-z0-9_ .-]{1,80}$/.test(o) || !/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+){0,3}$/.test(f)) { toast('Enter the object and the field, for example toolhead and max_accel', true); return; } if (g.pens.length >= 8) { toast('A graph can have 8 pens', true); return; } const k = 'k:' + o + '|' + f; penCat[k] = penCat[k] || { name: o + ' ' + f, unit: '', group: 'Other Klipper values' }; g.pens.push({ src: k, color: free(), style: 'line' }); ch(true); };
      $$('[data-gmove]').forEach((b) => { b.onclick = () => { const to = gi + +b.dataset.gmove; C.graphs.splice(to, 0, C.graphs.splice(gi, 1)[0]); gi = to; ch(true); }; });
      $('[data-gdel]').onclick = () => { C.graphs.splice(gi, 1); gi = Math.max(0, gi - 1); dirty = true; draw(); };
    }
    $$('[data-gi]').forEach((b) => { b.onclick = () => { gi = +b.dataset.gi; draw(); }; }); const ga = $('[data-gadd]'); if (ga) ga.onclick = () => { C.graphs.push({ name: 'New graph', live: true, prints: true, minutes: 30, min: null, max: null, size: 1, pens: [] }); gi = C.graphs.length - 1; dirty = true; draw(); };
    $$('[data-p]').forEach((e) => { e.oninput = () => { const old = get(e.dataset.p); let v = e.type === 'checkbox' ? e.checked : e.value; if (typeof old === 'number') { if (v === '') return; v = Number(v); } else if (typeof old === 'boolean' && typeof v === 'string') v = v === 'true'; put(e.dataset.p, v); }; });
    $$('[data-k]').forEach((e) => { e.oninput = () => { sc[e.dataset.k] = e.value; dirty = true; bar(); }; });
    $$('[data-kx]').forEach((b) => { b.onclick = () => tryIt(async () => { const r = await call('/api/settings', { secrets: { [b.dataset.kx]: '' } }); D.secrets = r.secrets; draw(); }); });
    $('[data-save]').onclick = (e) => tryIt(async () => { await save(); draw(); poll(); }, e.target); $('[data-undo]').onclick = () => { C = JSON.parse(JSON.stringify(D.cfg)); sc = {}; dirty = false; draw(); };
    $$('.set').forEach((r) => $$('input,select', r).forEach((e) => { if (/^[a-z]+\./i.test(e.getAttribute('aria-label') || '')) e.setAttribute('aria-label', $('b', r).textContent + ({ 'printer.bedX': ', X', 'printer.bedY': ', Y' }[e.dataset.p] || '')); }));
    const on = (s, f) => { const b = $(s); if (b) b.onclick = () => tryIt(() => f(b), b); };
    const showTry = async () => {
      clearTimeout(tryT); const e = $('#try'); if (!e) return; const r = await call('/api/test/progress').catch(() => null); if (!r || !r.cam || !$('#try')) return;
      $$('[data-try]').forEach((b) => { b.disabled = r.running; });
      e.innerHTML = `<div class="tryout">${r.pic ? `<img src="${r.pic}" alt="The picture that was tested">` : ''}<div class="grow"><b>${r.cam === 'nozzle' ? 'Nozzle camera' : 'Main camera'}</b>${r.running ? `<div><span class="spin"></span> ${esc(r.stage)}… <span class="num note">${clock(r.seconds)}</span></div>${r.others && r.others.length ? `<div class="note">Also in its memory: ${r.others.map(esc).join(', ')}</div>` : ''}` : r.error ? `<div class="bad">${esc(dot(r.error))}</div>` : `<div>${esc(r.text)}</div><div class="${r.ok ? 'ok' : 'warn'}">${esc(r.speed)}</div>${r.advice ? `<div class="note">${esc(r.advice)}</div>` : ''}`}</div></div>`;
      if (r.running) tryT = setTimeout(showTry, 1000);
    };
    $$('[data-try]').forEach((b) => { b.onclick = () => tryIt(async () => { if (dirty) { await save(true); bar(); } await call('/api/test/' + b.dataset.try, {}); showTry(); }); });
    if (sec === 'ai') showTry();
    on('[data-find]', async () => { await save(true); const f = await call('/api/find', {}); found = f; if (f.bed) { C.printer.bedX = f.bed[0]; C.printer.bedY = f.bed[1]; } let n = 0; for (const [k, re] of [['overview', null], ['nozzle', /nozzle|tool|head/i]]) if (!C.cameras[k].stream && f.cams.length) { const c = re ? f.cams.find((x) => re.test(x.name)) : f.cams.find((x) => !/nozzle|tool|head/i.test(x.name)) || f.cams[0]; if (c) { Object.assign(C.cameras[k], c); n++; } } await save(true); draw(); $('#fr').textContent = 'Connected. ' + f.cams.length + ' camera' + (f.cams.length === 1 ? '' : 's') + ' found.' + (n ? ' Check that they are the right way round below.' : ''); });
    $$('select[data-cam]').forEach((e) => { e.onchange = () => { const c = e.value === '' ? { name: '', stream: '', snapshot: '', rotate: 0, flipH: false, flipV: false } : found.cams[+e.value]; Object.assign(C.cameras[e.dataset.cam], c); dirty = true; bar(); }; });
    $$('[data-test]').forEach((b) => { b.onclick = () => tryIt(async () => { const o = $(`[data-r="${b.dataset.test}"]`); o.textContent = 'Working…'; try { if (dirty) await save(true); bar(); const r = await call('/api/test/' + b.dataset.test, {}); o.textContent = r.text; } catch (e) { o.textContent = e.message; } }, b); });
    $$('[data-use]').forEach((b) => { b.onclick = () => tryIt(async () => { C.ai.visionModel = b.dataset.use; if (!C.ai.visionUrl) { dirty = true; draw(); toast('Now enter the Jetson\'s address and save'); return; } await save(true); draw(); poll(); }, b); });
    if (sec === 'ai' && D.cfg.ai.visionUrl && have === null) { have = []; call('/api/test/models', {}).then((r) => { have = r.models; if (sec === 'ai' && tab === 'settings' && !dirty && !$('#main :focus')) draw(); }).catch(() => { have = null; }); }
    on('[data-models]', async () => { if (dirty) await save(true); models = (await call('/api/test/models', {})).models; draw(); }); on('[data-phones]', async () => { if (dirty) await save(true); phones = (await call('/api/test/phones', {})).services; draw(); if (!phones.length) toast('No phone with the Home Assistant app was found', true); });
    on('[data-ref]', async () => { if (dirty) await save(true); await call('/api/nozzle-view', {}); D.hasRef = true; draw(); toast('Saved'); });
    const shape = (el, q, close) => { $('svg', el).innerHTML = q.map((p, i) => `<circle cx="${p[0] * 100}" cy="${p[1] * 100}" r="1.2" fill="#5ff0de"/>` + (i ? `<path d="M${q[i - 1][0] * 100} ${q[i - 1][1] * 100}L${p[0] * 100} ${p[1] * 100}" stroke="#5ff0de" stroke-width=".5"/>` : '')).join('') + (close ? `<path d="M${q[3][0] * 100} ${q[3][1] * 100}L${q[0][0] * 100} ${q[0][1] * 100}" stroke="#5ff0de" stroke-width=".5"/>` : ''); };
    const at = (e, el) => { const r = el.getBoundingClientRect(); return [Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)), Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))]; };
    on('[data-corners]', async () => { if (dirty) await save(true); $('#pickc').innerHTML = `<div class="pick"><img src="/api/cam/overview.jpg?${Date.now()}" alt="Main camera"><svg viewBox="0 0 100 100" preserveAspectRatio="none"></svg></div>`; const el = $('.pick'), q = []; el.onpointerdown = (e) => { if (q.length > 3) return; q.push(at(e, el)); shape(el, q, q.length === 4); if (q.length === 4) { put('cameras.corners', q); toast('Press Save to keep them'); } }; });
    on('[data-roi]', async () => { const b = C.cameras.nozzleRoi; $('#pickn').innerHTML = `<div class="pick"><img draggable="false" src="/api/nozzle-view.jpg?${Date.now()}" alt="Nozzle camera"><svg viewBox="0 0 100 100" preserveAspectRatio="none"></svg></div>`; const el = $('.pick'), dr = (r) => { $('svg', el).innerHTML = `<rect x="${r[0] * 100}" y="${r[1] * 100}" width="${r[2] * 100}" height="${r[3] * 100}" fill="#5ff0de22" stroke="#5ff0de" stroke-width=".6"/>`; }; dr(b); let s = null; el.onpointerdown = (e) => { s = at(e, el); el.setPointerCapture(e.pointerId); }; el.onpointermove = (e) => { if (!s) return; const p = at(e, el), r = [Math.min(s[0], p[0]), Math.min(s[1], p[1]), Math.abs(p[0] - s[0]), Math.abs(p[1] - s[1])]; dr(r); if (r[2] > 0.05 && r[3] > 0.05) put('cameras.nozzleRoi', r); }; el.onpointerup = () => { s = null; }; });
    on('[data-pkn]', async () => { if (!window.PublicKeyCredential) throw new Error('This browser or address cannot make passkeys. Use https.'); const n = await ask('Add a passkey', '<p class="note">A name to tell it apart later.</p><input style="width:100%" maxlength="40" value="' + esc(agent(navigator.userAgent)) + '" aria-label="Name">', 'Continue'); if (!n) return; try { await passkeyNew(n); } catch (e) { throw pkErr(e); } toast('Passkey added'); await loadSec(); });
    $$('[data-pkx]').forEach((b) => { b.onclick = async () => { if (await ask('Remove this passkey?', '<p>It can no longer be used to sign in here. Remove it from your password manager too.</p>', 'Remove', true)) tryIt(async () => { await call('/api/auth/passkey/remove', { id: b.dataset.pkx }); await loadSec(); }); }; });
    on('[data-pan]', async () => { const r = await call('/api/auth/panel/new', { name: 'Touch panel' }); const home = secu.you.remote || secu.you.https ? 'http://YOUR-SERVER:PORT' : location.origin; await loadSec(); ask('Panel link', `<p>Use this as the app's address in your dashboard. It is shown only once.</p><div class="mono" style="background:var(--inset);padding:10px;border-radius:8px;user-select:all">${esc(home)}/panel#${esc(r.key)}</div>${home.includes('YOUR') ? '<p class="note">Replace YOUR-SERVER:PORT with VoronCAM\'s address on your home network.</p>' : ''}`); });
    $$('[data-panx]').forEach((b) => { b.onclick = () => tryIt(async () => { await call('/api/auth/panel/remove', { id: b.dataset.panx }); await loadSec(); }); });
    const pr = $('[data-pr]'); if (pr) pr.onchange = () => tryIt(async () => { try { await call('/api/settings', { cfg: { security: { passkeyRemote: pr.checked } } }); } finally { await loadSec(); } });
    on('[data-npw]', async () => { await call('/api/auth/password', { password: $('#np').value }); toast('Password changed'); await loadSec(); }); $$('[data-end]').forEach((b) => { b.onclick = () => tryIt(async () => { await call('/api/auth/sessions/end', { id: b.dataset.end }); await loadSec(); }); });
  }
  tryIt(async () => { D = await call('/api/settings'); C = JSON.parse(JSON.stringify(D.cfg)); if (tab !== 'settings') return; draw(); if (sec === 'security') await loadSec(); if (C.printer.url) call('/api/find', {}).then((f) => { found = f; if (tab === 'settings' && !dirty && !$('#main :focus')) draw(); }).catch(() => {}); });
  const pulled = (s) => {
    const e = $('#pull'); if (!e) return; const q = s.ai.vision.pull;
    if (!q) { if (e.dataset.on) { e.innerHTML = '<p class="ok">The model is ready.</p>'; delete e.dataset.on; have = null; if (!dirty) draw(); } return; }
    if (q.active) e.dataset.on = '1'; else delete e.dataset.on;
    e.innerHTML = q.active ? `<div style="padding:4px 0 12px"><div class="row" style="margin-bottom:6px"><span class="grow">Downloading ${esc(q.model)} to the Jetson</span><b class="num">${q.percent}%</b></div><div class="bar"><i style="width:${q.percent}%"></i></div><p class="note" style="margin:6px 0 0">${q.bytes ? gb(q.bytes[0]) + ' of ' + gb(q.bytes[1]) + '. ' : ''}You can leave this page.</p></div>` : `<div class="row" style="padding:4px 0 12px"><span class="bad grow">${esc(q.error)}</span><button class="small" data-again>Try again</button></div>`;
    const a = $('[data-again]', e); if (a) a.onclick = () => tryIt(async () => { await call('/api/test/model', {}); poll(); }, a);
  };
  return { state: pulled, stop() { if (dirty && !window.confirm('Leave without saving?')) return false; clearTimeout(tryT); if (prev) prev.stop(); } };
}
gate();
