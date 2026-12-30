/*
 * Records a camera at a steady rate, so second N of the video is always second N of the print
 * (missed pictures are filled with the last one). Written in small pieces: if the server loses
 * power, everything up to the last few seconds can still be played.
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { turn } = require('./image');

class Recorder {
  constructor({ camera, cam, file, fps, calm, crf, width }) {
    // The video always runs at fps. While nothing special happens, a new picture is used only calm times a
    // second: repeated pictures take next to no space.
    Object.assign(this, { camera, file, fps, calm: calm || fps, fast: false, freshAt: 0 });
    this.t0 = Date.now(); this.written = 0; this.dead = false; this.err = ''; this.last = null;
    const vf = [...turn(cam), "scale='min(" + width + ",iw)':-2:in_range=pc:out_range=tv", 'format=yuv420p'];
    this.p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(fps), '-i', 'pipe:0',
      '-vf', vf.join(','), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(crf), '-g', String(fps * 8), '-threads', '2',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', '-y', file], { stdio: ['pipe', 'ignore', 'pipe'] });
    this.p.stderr.on('data', (d) => { this.err = (this.err + d).slice(-500); });
    this.p.stdin.on('error', () => {});
    this.closed = new Promise((r) => { const end = (e) => { if (e instanceof Error) this.err = e.message; this.dead = true; clearInterval(this.timer); r(); }; this.p.on('error', end); this.p.on('close', end); });
    this.timer = setInterval(() => this.tick(), 1000 / fps);
  }
  tick() {
    if (this.dead) return;
    const now = Date.now(), step = this.last && !this.fast && now - this.freshAt < 1000 / this.calm - 20;
    const f = !step && this.camera.frame && this.camera.at >= this.t0 - 5000 ? this.camera.frame : this.last; if (!step) this.freshAt = now;
    if (!f) return; // nothing yet: the gap is filled with the first picture
    this.last = f;
    const due = Math.floor((Date.now() - this.t0) / 1000 * this.fps) + 1;
    if (this.p.stdin.writableLength > 48 * 1048576) return; // the encoder is behind; it catches up below
    for (let n = 0; this.written < due && n < this.fps * 30; n++) { this.p.stdin.write(f); this.written++; }
  }
  async stop() {
    clearInterval(this.timer);
    if (!this.dead) this.p.stdin.end();
    const t = setTimeout(() => this.p.kill('SIGKILL'), 60000);
    await this.closed; clearTimeout(t);
  }
}

function run(args, ms = 30 * 60e3) {
  return new Promise((ok, no) => {
    const p = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = ''; const t = setTimeout(() => p.kill('SIGKILL'), ms);
    p.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    p.on('error', (e) => { clearTimeout(t); no(e); });
    p.on('close', (c) => { clearTimeout(t); c === 0 ? ok() : no(new Error(err.trim() || 'ffmpeg stopped with ' + c)); });
  });
}
/** Turns a recording in pieces into one that can be searched quickly. */
async function finish(file) {
  if (!fs.existsSync(file) || fs.statSync(file).size < 1000) return false;
  const tmp = file + '.fin.mp4';
  try { await run(['-i', file, '-c', 'copy', '-movflags', '+faststart', tmp]); fs.renameSync(tmp, file); return true; } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { /* none */ } return false; }
}
async function timelapse(files, seconds, target, out) {
  const list = out + '.txt';
  fs.writeFileSync(list, files.map((f) => "file '" + path.basename(f).replace(/'/g, '') + "'").join('\n'));
  try { await run(['-f', 'concat', '-safe', '1', '-i', list, '-an', '-vf', 'setpts=PTS/' + Math.max(1, seconds / target).toFixed(4) + ',fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-movflags', '+faststart', out]); } finally { fs.unlinkSync(list); }
}
module.exports = { Recorder, finish, timelapse, run };
