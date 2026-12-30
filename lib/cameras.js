/*
 * One connection per camera, shared by the recorder, the checks and everyone watching, so the
 * printer's small computer only ever sends each picture once. The connection is open only while
 * something needs it (a print, a viewer, a check).
 */
'use strict';
const { EventEmitter } = require('events');
const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);
const MAX_FRAME = 12 * 1024 * 1024;

/** Cuts a stream of bytes into JPEGs. Uses Content-Length when the camera sends it. */
class JpegSplitter {
  constructor(onFrame) { this.buf = Buffer.alloc(0); this.need = 0; this.onFrame = onFrame; }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.need) {
        if (this.buf.length < this.need) return;
        const f = this.buf.subarray(0, this.need); this.buf = this.buf.subarray(this.need); this.need = 0;
        if (f[0] === 0xff && f[1] === 0xd8) this.onFrame(Buffer.from(f));
        continue;
      }
      const s = this.buf.indexOf(SOI);
      if (s < 0) { if (this.buf.length > 65536) this.buf = this.buf.subarray(-4096); return; }
      const m = /content-length:\s*(\d+)[^\n]*\r?\n(?:[^\n]*\r?\n)*?\r?\n$/i.exec(this.buf.subarray(Math.max(0, s - 512), s).toString('latin1'));
      if (m && +m[1] > 100 && +m[1] < MAX_FRAME) { this.buf = this.buf.subarray(s); this.need = +m[1]; continue; }
      const e = this.buf.indexOf(EOI, s + 2);
      if (e < 0) { if (this.buf.length - s > MAX_FRAME) this.buf = Buffer.alloc(0); else if (s) this.buf = this.buf.subarray(s); return; }
      const f = Buffer.from(this.buf.subarray(s, e + 2)); this.buf = this.buf.subarray(e + 2);
      this.onFrame(f);
    }
  }
}

class Camera extends EventEmitter {
  constructor(id, urls) {
    super(); this.setMaxListeners(50);
    this.id = id; this.urls = urls; this.frame = null; this.at = 0; this.error = ''; this.fps = 0;
    this.wants = new Map(); this.running = false; this.abort = null; this.fails = 0; this.count = 0;
  }
  get configured() { const u = this.urls(); return !!(u.stream || u.snapshot); }
  /** Keep the camera connected for this long. */
  want(why, ms) { this.wants.set(why, Date.now() + ms); if (!this.running) this.run(); }
  wanted() { const n = Date.now(); for (const [k, t] of this.wants) if (t < n) this.wants.delete(k); return this.wants.size > 0; }
  got(f) {
    const n = Date.now();
    if (this.at) this.fps = this.fps * 0.9 + 0.1 * Math.min(60, 1000 / Math.max(1, n - this.at));
    this.frame = f; this.at = n; this.count++; this.error = ''; this.emit('frame', f);
  }
  fresh(maxAge = 5000) { return this.frame && Date.now() - this.at < maxAge ? this.frame : null; }
  /** The next picture taken after now. */
  next(ms = 8000) {
    this.want('next', ms + 1000);
    return new Promise((ok, no) => {
      const done = (f) => { clearTimeout(t); this.off('frame', done); ok(f); };
      const t = setTimeout(() => { this.off('frame', done); no(new Error(this.error || 'The camera sent no picture')); }, ms);
      this.on('frame', done);
    });
  }
  restart() { this.fails = 0; if (this.abort) this.abort.abort(); }
  async run() {
    this.running = true;
    while (this.wanted()) {
      const u = this.urls();
      if (!u.stream && !u.snapshot) { this.error = 'No camera chosen'; break; }
      const t0 = Date.now(), n0 = this.count;
      try {
        // after a few failed streams use single pictures, and try the stream again now and then
        if (u.stream && (!u.snapshot || this.fails < 3 || this.fails % 10 === 0)) await this.stream(u.stream);
        else await this.snap(u.snapshot);
      } catch (e) {
        if (this.wanted() && !(this.abort && this.abort.signal.aborted)) {
          const code = (e.cause && e.cause.code) || '';
          this.error = e.name === 'TimeoutError' || code === 'UND_ERR_BODY_TIMEOUT' ? 'The camera stopped sending pictures' : /ECONNREFUSED|EHOSTUNREACH|ENOTFOUND|ENETUNREACH/.test(code) ? 'The camera cannot be reached' : e.message;
        }
      }
      this.abort = null;
      if (this.count === n0) { this.fails++; await new Promise((r) => setTimeout(r, Math.min(15000, 1000 * this.fails))); } else {
        if (Date.now() - t0 > 20000) this.fails = 0;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    this.running = false; this.fps = 0;
    if (this.wanted() && this.configured) this.run();
  }
  async stream(url) {
    const ac = this.abort = new AbortController();
    let last = Date.now();
    const watch = setInterval(() => { if (!this.wanted()) ac.abort(); else if (Date.now() - last > 10000) { this.error = 'The camera stopped sending pictures'; ac.abort(); } }, 1000);
    try {
      const res = await fetch(url, { signal: ac.signal, redirect: 'error' });
      if (!res.ok) throw new Error('The camera answered ' + res.status);
      if (/text\/html|application\/json/.test(res.headers.get('content-type') || '')) throw new Error('That address is a web page, not a camera stream');
      const split = new JpegSplitter((f) => { last = Date.now(); this.got(f); });
      for await (const chunk of res.body) split.push(Buffer.from(chunk));
    } finally { clearInterval(watch); }
  }
  async snap(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!res.ok) throw new Error('The camera answered ' + res.status);
    const b = Buffer.from(await res.arrayBuffer());
    if (b[0] !== 0xff || b[1] !== 0xd8) throw new Error('The camera did not send a JPEG');
    this.got(b); await new Promise((r) => setTimeout(r, 700));
  }
}
/** A smaller copy of a camera's pictures for phones and slow links, made once for everyone who needs it. */
class SmallFeed extends EventEmitter {
  constructor(cam, shrink) { super(); this.setMaxListeners(50); this.cam = cam; this.shrink = shrink; this.on('newListener', (e) => { if (e === 'frame' && !this.going) { this.going = true; setImmediate(() => this.run()); } }); }
  async run() {
    let seen = 0;
    while (this.listenerCount('frame')) {
      const t = Date.now(), f = this.cam.fresh();
      if (f && this.cam.count !== seen) { seen = this.cam.count; try { this.emit('frame', await this.shrink(f)); } catch (e) { /* the next one */ } }
      await new Promise((r) => setTimeout(r, Math.max(50, 330 - (Date.now() - t))));
    }
    this.going = false;
  }
}
module.exports = { Camera, JpegSplitter, SmallFeed };
