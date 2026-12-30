/* Picture work through ffmpeg: turning, shrinking, and simple measurements that need no AI. */
'use strict';
const { spawn } = require('child_process');

let busy = 0; const queue = [];
const slot = () => (busy < 3 ? (busy++, Promise.resolve()) : new Promise((r) => queue.push(r)));
const free = () => { const n = queue.shift(); if (n) n(); else busy--; };

async function ff(args, input, max = 16 * 1048576) {
  await slot();
  try {
    return await new Promise((ok, no) => {
      const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
      const out = []; let n = 0, err = '';
      const t = setTimeout(() => p.kill('SIGKILL'), 20000);
      p.stdout.on('data', (d) => { n += d.length; if (n > max) p.kill('SIGKILL'); else out.push(d); });
      p.stderr.on('data', (d) => { err = (err + d).slice(-600); });
      p.stdin.on('error', () => {});
      p.on('error', (e) => { clearTimeout(t); no(e); });
      p.on('close', (c) => { clearTimeout(t); if (c === 0 && n) ok(Buffer.concat(out)); else no(new Error('ffmpeg: ' + (err.trim() || 'stopped with ' + c))); });
      p.stdin.end(input || undefined);
    });
  } finally { free(); }
}

/** Filter that puts a camera's picture the right way up. */
function turn(cam) {
  const f = [];
  if (cam.flipH) f.push('hflip');
  if (cam.flipV) f.push('vflip');
  if (cam.rotate === 90) f.push('transpose=1'); else if (cam.rotate === 180) f.push('hflip', 'vflip'); else if (cam.rotate === 270) f.push('transpose=2');
  return f;
}
const JPEG_IN = ['-f', 'mjpeg', '-i', 'pipe:0'];

/** An upright JPEG, at most w wide. */
function jpeg(buf, cam, w = 1280, q = 4) {
  const f = turn(cam);
  f.push("scale='min(" + w + ",iw)':-2");
  return ff([...JPEG_IN, '-frames:v', '1', '-vf', f.join(','), '-q:v', String(q), '-f', 'mjpeg', 'pipe:1'], buf);
}

const GW = 192, GH = 108;
async function gray(buf, cam) {
  const f = turn(cam); f.push('scale=' + GW + ':' + GH + ':flags=area', 'format=gray');
  const g = await ff([...JPEG_IN, '-frames:v', '1', '-vf', f.join(','), '-f', 'rawvideo', 'pipe:1'], buf);
  if (g.length < GW * GH) throw new Error('short picture');
  return g.subarray(0, GW * GH);
}

/** Brightness (0-255), contrast, and sharpness of a small gray picture. */
function measure(g) {
  let s = 0, s2 = 0, l = 0, l2 = 0, n = 0;
  for (let i = 0; i < g.length; i++) { s += g[i]; s2 += g[i] * g[i]; }
  for (let y = 1; y < GH - 1; y++) for (let x = 1; x < GW - 1; x++) {
    const i = y * GW + x, v = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - GW] - g[i + GW];
    l += v; l2 += v * v; n++;
  }
  const m = s / g.length;
  return { mean: m, contrast: Math.sqrt(Math.max(0, s2 / g.length - m * m)), sharp: l2 / n - (l / n) ** 2 };
}

/** How alike two pictures are in one area: 1 is the same, 0 is unrelated. Brightness changes do not matter. */
function alike(a, b, roi) {
  const x0 = Math.round(roi[0] * GW), y0 = Math.round(roi[1] * GH), x1 = Math.min(GW, Math.round((roi[0] + roi[2]) * GW)), y1 = Math.min(GH, Math.round((roi[1] + roi[3]) * GH));
  let n = 0, ma = 0, mb = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { ma += a[y * GW + x]; mb += b[y * GW + x]; n++; }
  if (!n) return 1;
  ma /= n; mb /= n;
  let ab = 0, aa = 0, bb = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const p = a[y * GW + x] - ma, q = b[y * GW + x] - mb; ab += p * q; aa += p * p; bb += q * q; }
  return aa < 1 || bb < 1 ? 0 : ab / Math.sqrt(aa * bb);
}
/** Mean difference between two pictures, to notice a frozen one. */
function diff(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; }

module.exports = { ff, jpeg, gray, measure, alike, diff, turn, GW, GH };
