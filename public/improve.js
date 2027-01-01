/* Getting better with use: what was missed, trying a question on marked pictures, and reports to paste into a chat. */
'use strict';
const MISS = [['spaghetti', 'Loose, tangled filament', 'overview'], ['came_off', 'A part came off the bed', 'overview'], ['layer_shift', 'Layers shifted', 'overview'], ['warping', 'Corners lifting', 'overview'], ['adhesion', 'First layer with gaps, or not sticking', 'nozzle'], ['runout', 'No plastic coming out', 'nozzle'], ['blob', 'Plastic stuck to the nozzle', 'nozzle'], ['bed', 'Something was on the bed', 'overview'], ['other', 'Something else', 'overview']];

/* ---------- it missed something ---------- */
/** o: { print, t, cams } for a recording, or { cams } for what the cameras see now. Gives back the new mark. */
async function missDialog(o) {
  const live = o.t == null, now = Date.now(); let what = '', cam = 'overview', note = '';
  const has = (k) => o.cams.includes(k), list = MISS.filter((m) => has(m[2]) || m[0] === 'other'), url = () => (live ? `/api/cam/${cam}.jpg?${now}` : `/api/print/${o.print}/still?big&cam=${cam}&t=${o.t}`);
  const p = ask('What did VoronCAM miss?', `<p class="note" style="margin-top:0">${live ? 'The camera picture of right now is saved with it.' : 'The picture at ' + clock(o.t) + ' is saved with it. Pick the moment when you could first see it.'} It becomes a test for questions, models and settings.</p>
    <div class="picks">${list.map(([k, t]) => `<label class="row chk"><input type="radio" name="miss" value="${k}"><span>${t}</span></label>`).join('')}</div>
    <div id="mcam" class="row" style="justify-content:flex-start;margin-top:10px" hidden><select aria-label="Camera">${[['overview', 'Main camera'], ['nozzle', 'Nozzle camera']].filter((c) => has(c[0])).map((c) => `<option value="${c[0]}">${c[1]}</option>`).join('')}</select></div>
    <textarea id="mnote" rows="2" maxlength="500" style="width:100%;margin-top:10px" placeholder="A note, if it helps" aria-label="Note"></textarea>
    <img id="mpic" alt="The picture that is saved" style="width:100%;border-radius:8px;margin-top:10px" hidden>`, 'Mark it');
  const yes = $('#modal [data-yes]'), img = $('#mpic'), sel = $('#mcam select'), show = () => { img.hidden = false; img.src = url(); }; yes.disabled = true; img.onerror = () => { img.hidden = true; };
  const check = () => { yes.disabled = !what || (what === 'other' && !note.trim()); $('#mnote').placeholder = what === 'other' ? 'What was it?' : 'A note, if it helps'; };
  $$('#modal [name=miss]').forEach((r) => { r.onchange = () => { what = r.value; $('#mcam').hidden = what !== 'other'; cam = what === 'other' ? sel.value : MISS.find((m) => m[0] === what)[2]; check(); show(); }; });
  sel.onchange = () => { cam = sel.value; show(); }; $('#mnote').oninput = (e) => { note = e.target.value; check(); };
  if (!(await p) || !what || (what === 'other' && !note.trim())) return null;
  const r = await tryIt(() => call('/api/missed', Object.assign({ what, note, cam }, live ? {} : { print: o.print, t: o.t }))); if (!r) return null;
  toast('Marked. The video of this print is kept.'); return r.missed;
}
/** The marks of one print, with what today's settings would have done. o: { video, seek(t), changed() } */
function MissedList(el, p, res, o) {
  const by = Object.fromEntries((res || []).map((r) => [r.id, r])), l = p.missed || []; el.hidden = !l.length; if (!l.length) { el.innerHTML = ''; return; }
  const today = (m) => { const r = by[m.id]; if (!r) return ''; return r.hit != null ? `<b class="ok">Today's settings notice it</b> <span class="note">${r.hit - m.t >= 5 ? dur(r.hit - m.t) + ' after this moment' : 'in time'}, at ${clock(r.hit)}</span>` : `<b class="warn">Still missed with today's settings</b> <span class="note">${r.peak == null ? 'The check did not look around then.' : 'The check got to ' + Math.round(r.peak * 100) + '%. It warns at 38%.'}</span>`; };
  el.innerHTML = `<h2>What it missed</h2>${l.map((m) => `<div class="miss" data-m="${m.id}"><button class="ghost" style="padding:0;color:var(--fg);text-align:left" ${o.video ? 'data-go' : 'disabled'}><b>${esc(m.text)}</b> <span class="note">at ${clock(m.t)}${m.layer ? ', layer ' + m.layer : ''}</span></button> ${camTag(m.cam)}${m.note ? `<div class="say">${esc(m.note)}</div>` : ''}<div>${today(m)}</div><img src="${media(`/api/media/${p.id}/pics/${esc(m.pic)}`)}" loading="lazy" alt="" style="width:100%;border-radius:8px;margin:6px 0"><div class="row ed"><button class="small" data-rep>Report this</button><button class="small" data-un>Remove the mark</button></div></div>`).join('')}`;
  $$('.miss', el).forEach((d) => { const m = l.find((x) => x.id === d.dataset.m), g = $('[data-go]', d); if (g) g.onclick = () => o.seek(m.t); $('[data-rep]', d).onclick = () => reportDialog({ print: p.id, missed: m.id }, m.note); $('[data-un]', d).onclick = () => tryIt(async () => { await call('/api/missed', { print: p.id, remove: m.id }); p.missed = p.missed.filter((x) => x !== m); o.changed(); }, $('[data-un]', d)); });
}

/* ---------- a report to paste into a chat ---------- */
/** A plain zip without compression: the pictures are compressed already. files: [[name, bytes]] */
function zip(files) {
  const T = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; }), crc = (b) => { let c = 0xffffffff; for (const x of b) c = T[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const d = new Date(), time = d.getHours() << 11 | d.getMinutes() << 5 | d.getSeconds() >> 1, date = (d.getFullYear() - 1980) << 9 | (d.getMonth() + 1) << 5 | d.getDate(), out = [], dir = []; let at = 0;
  const head = (sig, f) => { const b = new DataView(new ArrayBuffer(f.reduce((a, x) => a + x[0], 4))); b.setUint32(0, sig, true); let i = 4; for (const [n, v] of f) { if (n === 2) b.setUint16(i, v, true); else b.setUint32(i, v, true); i += n; } return new Uint8Array(b.buffer); };
  for (const [name, b] of files) {
    const n = new TextEncoder().encode(name), same = [[2, 0x800], [2, 0], [2, time], [2, date], [4, crc(b)], [4, b.length], [4, b.length], [2, n.length], [2, 0]];
    dir.push(head(0x02014b50, [[2, 20], [2, 20], ...same, [2, 0], [2, 0], [2, 0], [4, 0], [4, at]]), n); const h = head(0x04034b50, [[2, 20], ...same]); out.push(h, n, b); at += h.length + n.length + b.length;
  }
  const size = dir.reduce((a, x) => a + x.length, 0); return new Blob([...out, ...dir, head(0x06054b50, [[2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, at], [2, 0]])], { type: 'application/zip' });
}
const bytesOf = (data) => Uint8Array.from(atob(data.split(',')[1]), (c) => c.charCodeAt(0));
function saveAs(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60e3); }
/** Copies from a box on the page. Works without https too, where the newer way is switched off by browsers. */
async function copyBox(box) {
  if (navigator.clipboard && isSecureContext) { try { await navigator.clipboard.writeText(box.value); return true; } catch (e) { /* the old way */ } }
  box.focus(); box.setSelectionRange(0, box.value.length); return document.execCommand('copy');
}
/** what: { print, alert | look | missed | t }, or {} for the app itself. */
async function reportDialog(what, hint) {
  const r = await tryIt(() => call('/api/report', what)); if (!r) return; let said = hint || '';
  const pics = r.pics, canCopy = isSecureContext && navigator.clipboard && window.ClipboardItem, empty = 'Not described yet.', name = 'voroncam-report-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  wide('Report this', `<p class="note" style="margin-top:0">For a new chat with Claude, or anyone who helps you. Copy the text and paste it, then add the pictures. Addresses and keys are left out.${pics.length ? ' Look at the pictures before you share them.' : ''}</p>
    <label><b>What is wrong, and what did you expect?</b><textarea id="rs" rows="3" maxlength="2000" style="width:100%;margin-top:6px" placeholder="For example: it called this a failed print, but it was only stringing.">${esc(said)}</textarea></label>
    <div class="row" style="justify-content:flex-start;margin-top:10px"><button class="pri" data-ct>Copy the text</button><button data-zip>${pics.length ? 'Save text and pictures (.zip)' : 'Save as a file'}</button></div>
    ${pics.length ? `<div class="rpics">${pics.map((p, i) => `<figure><img src="${p.data}" alt=""><figcaption class="note">${esc(p.label)}</figcaption><button class="small" data-cp="${i}">${canCopy ? 'Copy picture' : 'Save picture'}</button></figure>`).join('')}</div>` : ''}
    <details style="margin-top:12px"><summary class="note">See the text</summary><textarea id="rt" class="mono" rows="18" readonly style="width:100%;margin-top:6px" aria-label="Report"></textarea></details>`);
  const box = $('#rt'), fill = () => { box.value = r.text.replace('{said}', () => said.trim() || empty); }; fill(); $('#rs').focus(); $('#rs').oninput = (e) => { said = e.target.value; fill(); };
  $('[data-ct]').onclick = async () => { const d = box.closest('details'), was = d.open; d.open = true; const ok = await copyBox(box).catch(() => false); if (ok) d.open = was; toast(ok ? 'Text copied' : 'Select the text below and copy it', !ok); };
  $('[data-zip]').onclick = () => { const t = new TextEncoder().encode(box.value); if (pics.length) saveAs(zip([['report.md', t], ...pics.map((p) => [p.name, bytesOf(p.data)])]), name + '.zip'); else saveAs(new Blob([t], { type: 'text/markdown' }), name + '.md'); };
  $$('[data-cp]').forEach((b) => { b.onclick = () => tryIt(async () => {
    const p = pics[+b.dataset.cp]; if (!canCopy) return saveAs(new Blob([bytesOf(p.data)], { type: 'image/jpeg' }), name + '-' + p.name);
    const img = $('img', b.closest('figure')), png = new Promise((ok, no) => { const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight; c.getContext('2d').drawImage(img, 0, 0); c.toBlob((x) => (x ? ok(x) : no(new Error('The picture could not be copied'))), 'image/png'); });
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); toast('Picture copied'); }, b); });
}

/* ---------- a question, tried on the marked pictures ---------- */
const markText = (r) => (r.mark === 'missed' || r.src === 'missed' ? 'Missed: ' + esc(r.what) : `It said ${esc((SAID[mainWord(r.was)] || ['', mainWord(r.was)])[1].toLowerCase())}, you marked that ${esc(r.mark || r.src)}`);
function ScoreQuestion(el, kind, text) {
  let R = null, t = 0, dead = false, f = 'diff'; const of = (x) => (x[1] ? x[0] + ' of ' + x[1] : '–');
  const draw = () => {
    const c = (R && R.counts && R.counts[kind]) || { bad: 0, good: 0 }, n = c.bad + c.good, run = R && R.running, J = R && R.rows && R.kind === kind ? R : null, w = run ? null : J;
    const differs = (r) => !r.old || !r.old.fits || (w.changed && (!r.new || !r.new.fits)), rows = w ? w.rows.filter((r) => f === 'all' || differs(r)) : [];
    const res = (a) => (!a ? '<span class="note">–</span>' : a.error ? `<span class="bad">${esc(a.error)}</span>` : `<span class="${a.fits ? 'ok' : 'bad'}">${a.fits ? '✓' : '✗'}</span> ${answer(a.v)}<div class="note">${esc(a.v.reason)}</div>`);
    const say = () => { const a = w.old, b = w.new; if (!b) return ''; if (a.failed || b.failed) return 'Some pictures got no answer, so the two cannot be compared fairly. Try again.'; const d = b.bad[0] - a.bad[0], g = b.good[0] - a.good[0]; return !d && !g ? 'Both questions do equally well here.' : d >= 0 && g >= 0 ? 'The new question does better here.' : d <= 0 && g <= 0 ? 'The saved question does better here.' : d > 0 ? 'The new question catches more, but also raises more false alarms.' : 'The new question raises fewer false alarms, but also catches less.'; };
    el.innerHTML = `<h2>Try it on your marked pictures</h2><p class="note">The AI looks again at pictures you marked, with the saved question and with the text above. Nothing is saved or changed. Only while nothing is printing.</p>
      <p><b class="num">${n}</b> marked picture${n === 1 ? '' : 's'} for this question: <span class="num">${c.bad}</span> with a problem, <span class="num">${c.good}</span> without.${n > 40 ? ' It uses 40 of them.' : ''}${n < 3 ? ' <span class="warn">It needs at least 3.</span> Mark answers under AI history on a print\'s page, or mark what was missed.' : !c.bad || !c.good ? ` <span class="warn">${c.bad ? 'None without a problem, so false alarms cannot be seen.' : 'None with a problem, so you cannot see whether it still catches them.'}</span>` : n < 15 ? ' That is few: take the result as a hint.' : ''}</p>
      <div class="row"><button class="pri" data-score ${run || n < 3 ? 'disabled' : ''}>Compare the questions</button>${run ? `<span class="note"><span class="spin"></span> ${esc(R.stage)}, ${R.done} of ${R.total}</span><button class="small" data-stop>Stop</button>` : ''}</div>
      ${w ? `${w.error ? `<p class="warn">${esc(dot(w.error))} These are the pictures it got to.</p>` : ''}${w.new && !w.error ? `<p><b>${say()}</b></p>` : ''}<div class="wide" style="margin-top:10px"><table class="list"><tr><th></th><th>Saved question</th>${w.changed ? '<th>New question</th>' : ''}</tr><tr class="num"><td>Problems caught</td><td>${of(w.old.bad)}</td>${w.changed ? `<td>${of(w.new.bad)}</td>` : ''}</tr><tr class="num"><td>Good ones left alone</td><td>${of(w.old.good)}</td>${w.changed ? `<td>${of(w.new.good)}</td>` : ''}</tr>${w.old.failed || (w.new && w.new.failed) ? `<tr class="num"><td>No answer</td><td>${w.old.failed}</td>${w.changed ? `<td>${w.new.failed}</td>` : ''}</tr>` : ''}<tr class="num"><td>Average time</td><td>${secs(w.old.ms || null)}</td>${w.changed ? `<td>${secs(w.new.ms || null)}</td>` : ''}</tr></table></div>
        <p class="note">${when(w.at)}, ${esc(w.model)}. Saved pictures are smaller than what the AI sees while printing, so compare the two columns, not with real life.</p>
        ${w.changed ? `<details><summary class="note">The new question of this comparison</summary><div class="mono" style="padding:8px 0">${w.text ? esc(w.text) : 'The built-in one'}</div></details>` : ''}
        <div class="seg" style="margin:8px 0"><button data-sf="diff" class="${f === 'diff' ? 'on' : ''}">Mistakes <span class="num">${w.rows.filter(differs).length}</span></button><button data-sf="all" class="${f === 'all' ? 'on' : ''}">All <span class="num">${w.rows.length}</span></button></div>
        ${rows.length ? `<div class="wide"><table class="list cmp"><tr><th>Picture</th><th>Saved question</th>${w.changed ? '<th>New question</th>' : ''}</tr>${rows.map((r) => `<tr><td><img src="/api/media/${r.print}/${esc(r.file)}" loading="lazy" alt="" style="width:150px;border-radius:6px;display:block"><span class="note" style="display:block;white-space:normal;max-width:150px">${markText(r)}</span></td><td class="w">${res(r.old)}</td>${w.changed ? `<td class="w">${res(r.new)}</td>` : ''}</tr>`).join('')}</table></div>` : '<p class="note">No mistakes.</p>'}` : ''}`;
    $$('[data-sf]', el).forEach((b) => { b.onclick = () => { f = b.dataset.sf; draw(); }; });
    const g = $('[data-score]', el); g.onclick = () => tryIt(async () => { R = await call('/api/score-question', { kind, text: text() }); draw(); step(); }, g);
    const s = $('[data-stop]', el); if (s) s.onclick = () => tryIt(async () => { await call('/api/score-question', { stop: true }); }, s);
  };
  const step = () => { clearTimeout(t); if (dead || !R || !R.running) return; t = setTimeout(async () => { try { R = await call('/api/score-question'); if (!dead) draw(); } catch (e) { /* later */ } step(); }, 2000); };
  draw(); call('/api/score-question').then((r) => { if (dead) return; R = r; draw(); step(); }).catch(() => {});
  return { stop() { dead = true; clearTimeout(t); } };
}
