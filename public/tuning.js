/* The tuning assistant: test print, sharp pictures of every sample, and a suggestion. You decide. */
'use strict';
const SURE = { high: ['ok', 'Clear winner'], medium: ['acc', 'Likely best'], low: ['warn', 'Too close to call'], edge: ['warn', 'At the end of the range'], none: ['', 'Your choice'] };
function Tuning() {
  let D = null, t = 0, dead = false, test = 'pa', open = null, form = {}, cam = null, had = '';
  $('#main').innerHTML = '<p class="note">Loading…</p>';
  const T = () => D.tests, fmt = (k, v) => (v > 0 && k === 'first' ? '+' : '') + Number(v).toFixed(T()[k].digits || 2) + (T()[k].unit || '');
  const init = () => { const d = T()[test]; form = { temp: form.temp || D.now.temp || 240, bed: form.bed == null ? D.now.bed || 60 : form.bed, flow: form.flow || 1, filament: form.filament == null ? D.now.filament : form.filament, from: d.from, to: d.to, step: d.step }; };
  const num = (k, n, u, st) => `<label class="xy">${n} <input type="number" data-o="${k}" value="${form[k]}" step="${st || 'any'}" aria-label="${n}">${u ? ' ' + u : ''}</label>`;
  const row = (a, d, c) => `<div class="set"><div><b>${a}</b>${d ? `<span class="d">${d}</span>` : ''}</div><div class="c">${c}</div></div>`;
  const busy = () => D.run || /printing|paused/.test(D.printer);

  function setup() {
    const d = T()[test], first = !D.look;
    return `<div class="card"><h2>New test</h2><div class="seg tests">${Object.entries(T()).filter(([k]) => k !== 'aim').map(([k, x]) => `<button data-t="${k}" class="${test === k ? 'on' : ''}">${x.name}</button>`).join('')}${D.look ? `<button data-t="aim" class="${test === 'aim' ? 'on' : ''}">Aim the camera</button>` : ''}</div>
      ${first ? `<div class="step"><b>First, aim the camera.</b> It is needed once, so VoronCAM knows where a sample must be to be seen sharply.${test === 'aim' ? '' : ' <button class="small" data-t="aim">Go to aiming</button>'}</div>` : ''}<p>${d.about}</p>
      ${test === 'aim' ? '' : row('Range', '<span id="tn"></span>', num('from', 'From') + num('to', 'To') + num('step', 'Step'))}
      ${row('Temperatures', '°C, taken from your last print', num('temp', 'Hotend') + num('bed', 'Bed'))}
      ${test === 'aim' ? '' : row('Flow ratio now', 'The one in your filament settings', num('flow', '', '', '0.01')) + row('Filament', 'To find this test again later', `<input type="text" data-o="filament" maxlength="60" value="${esc(form.filament)}" aria-label="Filament">`)}
      <div class="row" style="margin-top:12px"><button class="pri" data-start ${busy() || !D.online || !D.camera || (first && test !== 'aim') ? 'disabled' : ''}>Start the test</button><button data-file>Look at the G-code</button><span class="note">${!D.camera ? 'Needs a nozzle camera. Choose it in Settings.' : !D.online ? 'The printer is not connected.' : D.run ? 'A test is running.' : busy() ? 'The printer is busy. You can start when the print is done.' : 'About ' + d.minutes + ' min, plus heating and leveling.'}</span></div>
      <details style="margin-top:10px"><summary class="note">Start and end lines</summary><p class="note">What the test runs before and after itself. The first one must heat, home and level, and may prime.</p>${row('Start', '', `<input type="text" id="ts" class="mono" aria-label="Start line">`)}${row('End', '', `<input type="text" id="te" class="mono" aria-label="End line">`)}<button class="small" data-lines>Save the lines</button></details></div>`;
  }
  const aimed = () => !D.look ? '' : `<div class="card"><h2>Camera aim</h2>${row('Aimed', when(D.look.at) + '. Aim again if the camera was moved.', '')}${row('Lines run', D.look.sure ? 'So that they go across the picture' : '<span class="warn">This could not be worked out. In the nozzle picture, do left-to-right moves go across it? If not, choose the other one.</span>', `<div class="seg">${[['x', 'Left to right'], ['y', 'Front to back']].map(([k, n]) => `<button data-ax="${k}" class="${D.look.axis === k ? 'on' : ''}">${n}</button>`).join('')}</div>`)}</div>`;
  function running(r) {
    return `<div class="card"><h2>${T()[r.test].name}</h2><div class="job"><div class="grow"><div class="name"><span class="spin"></span> ${esc(r.stage || 'Working')}</div><div class="note">${r.values.length > 1 ? r.values.length + ' samples, ' + fmt(r.test, r.values[0]) + ' to ' + fmt(r.test, r.values[r.values.length - 1]) : 'One cross'}</div></div><button class="danger" data-stop>Stop the test</button></div><div class="cam" id="tcam" style="margin-top:12px"><img alt="Nozzle camera" src="data:,"><div class="tag"><b></b>Nozzle</div><div class="msg" hidden></div></div></div>`;
  }
  function result(r) {
    const d = T()[r.test], pic = (n) => `/api/tune/pic/${r.id}/${n}.jpg`, head = `<div class="row" style="margin-bottom:10px"><h2 class="grow" style="margin:0">${d.name}, ${when(r.at)}</h2><button class="small" data-shut>Close</button></div>`;
    if (r.status === 'stopped') return `<div class="card">${head}<p>${esc(dot(r.message))}</p></div>`;
    if (r.status === 'measuring') return `<div class="card">${head}<p><span class="spin"></span> Measuring the pictures</p></div>`;
    if (r.test === 'aim') { const top = Math.max(...r.sharp); return `<div class="card">${head}<p>Find the picture where the cross is sharp and not hidden by the nozzle. Then <b>tap the middle of the cross</b> in it.</p><div class="aims">${r.views.map((_, n) => r.sharp[n] ? `<div class="aim ${r.chosen === n ? 'on' : ''}" data-aim="${n}"><img src="${pic(n)}" loading="lazy" alt="Picture ${n + 1}" draggable="false">${r.sharp[n] >= top * 0.85 ? '<span class="pill plain acc">Sharp</span>' : ''}</div>` : '').join('')}</div></div>`; }
    const s = SURE[r.advice.sure], sc = r.results.map((x) => x.score).filter((x) => x != null), hi = Math.max(...sc, 1e-9), c = r.chosen;
    return `<div class="card">${head}<div class="row"><span class="pill ${s[0]}">${s[1]}</span><span>${r.advice.best != null ? 'Suggested: <b>' + fmt(r.test, r.values[r.advice.best]) + '</b>. ' : ''}${esc(r.advice.text)}</span></div><p class="note">Shorter bars are better. Compare the pictures yourself before you choose: light and the bed's pattern can fool the measuring.</p>
      <div class="samples">${r.results.map((x, i) => `<div class="sample ${i === r.advice.best ? 'best' : ''} ${c === x.value ? 'on' : ''}"><div class="sp">${x.pics.map((n) => `<button data-pic="${n}" aria-label="Show larger"><img src="${pic(n)}" loading="lazy" alt=""></button>`).join('') || '<span class="note">No picture</span>'}</div><div class="row"><b class="num grow">${fmt(r.test, x.value)}</b><button class="small ${c === x.value ? 'pri' : ''}" data-ch="${x.value}">${c === x.value ? 'Chosen' : 'Choose'}</button></div>${x.score != null ? `<div class="bar"><i style="width:${Math.max(2, x.score / hi * 100)}%"></i></div>` : `<div class="note">${esc(x.why || 'Not measured')}</div>`}</div>`).join('')}</div>
      ${typeof c === 'number' ? `<div class="step"><b>Use ${fmt(r.test, c)}</b><br>${esc(d.use)}${r.test === 'flow' ? ` With your ${r.flow} that makes <b>${(r.flow * c).toFixed(3)}</b>.` : ''}${r.test === 'pa' ? `<div class="row" style="margin-top:8px"><button data-use>Set it on the printer now</button><span class="note">${r.used ? 'Set. ' : ''}Lasts until Klipper restarts. The value in OrcaSlicer counts for your prints.</span></div>` : ''}</div>` : ''}</div>`;
  }
  const past = () => `<div class="card"><h2>Earlier tests</h2>${D.runs.length ? `<div class="wide"><table class="list"><tr><th>Test</th><th>When</th><th>Filament</th><th>Chosen</th><th></th></tr>${D.runs.map((r) => `<tr><td><button class="link" data-open="${r.id}">${T()[r.test].name}</button></td><td class="num">${when(r.at)}</td><td>${esc(r.filament || '–')}</td><td class="num">${r.status === 'stopped' ? 'Stopped' : r.test === 'aim' ? (r.chosen != null ? 'Aimed' : 'Not finished') : typeof r.chosen === 'number' ? fmt(r.test, r.chosen) : r.advice && r.advice.best != null ? 'Suggested ' + fmt(r.test, r.values[r.advice.best]) : '–'}</td><td><button class="small ghost" data-del="${r.id}">Delete</button></td></tr>`).join('')}</table></div>` : '<p class="note" style="margin:0">None yet.</p>'}</div>`;

  function draw() {
    if (dead) return; if (cam) { cam(); cam = null; } const o = open && D.runs.find((r) => r.id === open);
    $('#main').innerHTML = `<div class="row" style="margin-bottom:14px"><h1>Tuning</h1></div><div class="tune"><div class="stack">${D.run ? running(D.run) : ''}${o ? result(o) : ''}${D.run ? '' : setup()}</div><div class="stack">${aimed()}${past()}</div></div>`;
    const on = (s, f) => $$(s).forEach((b) => { b.onclick = () => f(b); });
    if (D.run) { const el = $('#tcam'); cam = feed($('img', el), 'nozzle', (x) => { const m = $('.msg', el); m.textContent = x; m.hidden = !x; }); }
    on('[data-t]', (b) => { test = b.dataset.t; init(); draw(); }); on('[data-shut]', () => { open = null; draw(); }); on('[data-open]', (b) => { open = b.dataset.open; draw(); scrollTo(0, 0); });
    $$('[data-o]').forEach((e) => { e.oninput = () => { form[e.dataset.o] = e.type === 'number' ? (e.value === '' ? '' : +e.value) : e.value; count(); }; });
    on('[data-start]', begin); on('[data-stop]', async () => { if (await ask('Stop the test?', '<p>The print is cancelled. Pressure advance goes back to what it was.</p>', 'Stop', true)) tryIt(async () => { D = await call('/api/tune/stop', {}); toast('Stopping'); }); });
    on('[data-file]', (b) => tryIt(async () => { const r = await call('/api/tune/plan', Object.assign({ test, file: true }, form)); wide('The test as G-code', `<div class="mono scroll" style="max-height:60vh">${esc(r.gcode.slice(0, 60000))}${r.gcode.length > 60000 ? '\n…' : ''}</div>`); }, b));
    on('[data-ax]', (b) => tryIt(async () => { D = await call('/api/tune/turn', { axis: b.dataset.ax }); draw(); }));
    on('[data-ch]', (b) => tryIt(async () => { D = await call('/api/tune/choose', { id: open, value: +b.dataset.ch }); draw(); }));
    on('[data-use]', (b) => tryIt(async () => { D = await call('/api/tune/use', { id: open }); draw(); toast('Set until Klipper restarts'); }, b));
    on('[data-del]', async (b) => { if (await ask('Delete this test?', '<p>Its pictures and result are removed.</p>', 'Delete', true)) tryIt(async () => { D = await call('/api/tune/delete', { id: b.dataset.del }); if (open === b.dataset.del) open = null; draw(); }); });
    on('[data-pic]', (b) => { wide('Sample ' + $('b', b.closest('.sample')).textContent, `<img src="${$('img', b).src}" alt="" style="width:100%;border-radius:8px">`); });
    $$('[data-aim] img').forEach((i) => { i.onclick = (e) => tryIt(async () => { const q = i.getBoundingClientRect(), spot = [(e.clientX - q.left) / q.width, (e.clientY - q.top) / q.height], n = +i.parentElement.dataset.aim; const p = await wide2(i.src, spot); if (!p) return; D = await call('/api/tune/aim', { id: open, n, spot: p }); toast('Aimed. Now you can run the tests'); open = null; test = 'pa'; init(); draw(); }); });
    const s = $('#ts'); if (s) { call('/api/settings').then((r) => { if (!s.isConnected) return; s.value = r.cfg.tune.start; $('#te').value = r.cfg.tune.end; }).catch(() => {}); on('[data-lines]', (b) => tryIt(async () => { await call('/api/settings', { cfg: { tune: { start: s.value, end: $('#te').value } } }); toast('Saved'); }, b)); }
    count(); had = sig();
  }
  /** The chosen picture once more, large, so the middle can be placed exactly. */
  function wide2(src, spot) {
    return new Promise((ok) => {
      const p = ask('Is this the middle of the cross?', `<p class="note" style="margin-top:0">Tap to move the mark.</p><div class="pick"><img src="${src}" alt="" draggable="false"><svg viewBox="0 0 100 100" preserveAspectRatio="none"></svg></div>`, 'Yes, use it'); $('.modal').classList.add('xl');
      const el = $('.pick'), dr = () => { const [x, y] = spot.map((v) => v * 100); $('svg', el).innerHTML = `<path d="M${x - 4} ${y}H${x + 4}M${x} ${y - 7}V${y + 7}" stroke="#5ff0de" stroke-width=".5" vector-effect="non-scaling-stroke" style="stroke-width:2.5px"/>`; }; dr();
      el.onpointerdown = (e) => { const q = el.getBoundingClientRect(); spot = [(e.clientX - q.left) / q.width, (e.clientY - q.top) / q.height]; dr(); }; p.then((y) => ok(y ? spot : null));
    });
  }
  const count = () => { const e = $('#tn'); if (!e) return; const n = Math.floor((form.to - form.from) / form.step + 1e-6) + 1, m = T()[test].max; e.textContent = n >= 3 && n <= m ? n + ' samples' : n > m ? n + ' samples are too many, ' + m + ' at most' : 'At least 3 samples are needed'; e.className = n >= 3 && n <= m ? '' : 'bad'; };
  async function begin() {
    if (!(await ask('Start ' + T()[test].name.toLowerCase() + '?', `<p>The printer <b>heats, homes and moves right away</b>, with the hotend at ${esc(form.temp)} °C and the bed at ${esc(form.bed)} °C.</p><p>Stay near it, and check that:</p><ul><li>the bed is empty and clean</li><li>the right filament is loaded</li><li>nothing is in the way of the toolhead and its camera</li></ul>`, 'All clear, start'))) return;
    const go_ = (force) => call('/api/tune/start', Object.assign({ test, clear: true, force }, form)); toast('Checking the bed and sending the test'); const b = $('[data-start]'); if (b) b.disabled = true;
    try { try { D = await go_(false); } catch (e) { if (!/something on the bed/.test(e.message) || !(await ask('Is the bed really clear?', `<p>${esc(dot(e.message))}</p>`, 'It is clear, start', true))) throw e; D = await go_(true); } open = D.run ? D.run.id : null; draw(); scrollTo(0, 0); } catch (e) { toast(e.message, true); if (b) b.disabled = false; }
    tick();
  }
  const sig = () => JSON.stringify([D.run && [D.run.id], D.runs.map((r) => [r.id, r.status, r.chosen]), D.look && D.look.at, D.printer, D.online]);
  async function tick() {
    clearTimeout(t); if (dead) return;
    try { const was = D && D.run && D.run.id; const n = await call('/api/tune'); if (dead) return; const first = !D; D = n; if (first) { init(); if (!D.look) { test = 'aim'; init(); } if (D.run) open = D.run.id; const u = D.runs.find((r) => r.status === 'done' && r.chosen == null && Date.now() - r.at < 12 * 3600e3); if (u && !D.run) open = u.id; draw(); } else { if (was && !D.run) open = was; if (sig() !== had && !$('#modal').innerHTML && !$('#main input:focus')) draw(); else if (D.run) { const e = $('.job .name'); if (e) e.innerHTML = '<span class="spin"></span> ' + esc(D.run.stage || 'Working'); } } } catch (e) { if (!D) $('#main').innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
    t = setTimeout(tick, D && (D.run || D.runs.some((r) => r.status === 'measuring')) ? 1500 : 6000);
  }
  tick(); return { stop() { dead = true; clearTimeout(t); if (cam) cam(); } };
}
