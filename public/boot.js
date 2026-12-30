/* The loading screen stays until the page has its first real data, and at least long enough to finish its print once per visit. A tap skips it. */
'use strict';
const Boot = (() => {
  const el = document.getElementById('boot'), st = document.getElementById('bt-status'), xyz = document.getElementById('bt-xyz'), t0 = Date.now(); let seen = false, gone = false, wait = 0;
  try { seen = sessionStorage.getItem('vc-boot') === '1'; } catch (e) { /* private window */ }
  const least = seen || matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 2500;
  const pad = (n) => n.toFixed(1).padStart(5, '0'), tick = setInterval(() => { const s = Math.min(1, Math.max(0, (Date.now() - t0 - 700) / 1440)); xyz.textContent = 'X ' + pad(175 + 56 * Math.sin(Date.now() / 57)) + '  Y 175.0  Z ' + pad(s * 25.6); }, 90);
  function hide() { if (gone) return; gone = true; clearInterval(tick); clearTimeout(wait); el.classList.add('off'); setTimeout(() => el.remove(), 380); try { sessionStorage.setItem('vc-boot', '1'); } catch (e) { /* none */ } }
  let ready = false; el.addEventListener('click', () => { if (ready) hide(); else st.textContent = 'Almost there'; });
  return {
    say(t) { if (!gone) st.textContent = t; },
    version(v) { document.getElementById('bt-ver') && (document.getElementById('bt-ver').textContent = 'v' + v, document.getElementById('bt-rev').textContent = v); },
    done() { ready = true; if (!gone) wait = setTimeout(hide, Math.max(0, least - (Date.now() - t0))); },
    get on() { return !gone; },
  };
})();
