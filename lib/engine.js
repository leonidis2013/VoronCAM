/*
 * Decides how worried to be. No cameras or clocks in here, so old prints can be replayed through
 * it with new settings, and it can be tested.
 *
 * Every check ends up as a risk from 0 to 1. WARN and ACT are the two lines it can cross.
 */
'use strict';
const WARN = 0.38, ACT = 0.78;

function blank() { return { risk: 0, level: 0, snooze: 0, detail: '' }; }

class Engine {
  constructor(checks) { this.checks = checks; this.s = {}; this.reset(); }
  reset() { for (const k of ['failure', 'firstLayer', 'runout', 'nozzle', 'camera', 'bed']) this.s[k] = blank(); Object.assign(this.s.failure, { ewm: 0, n: 0, sum: 0, extra: 0, vis: [], hot: 0 }); this.s.firstLayer.list = []; this.s.runout.miss = 0; Object.assign(this.s.nozzle, { off: 0, blob: 0 }); this.s.camera.bad = {}; }
  sens(k) { return (this.checks[k] && this.checks[k].sens) || 1; }

  /** p: the detector's summed confidence for one picture of the whole printer. */
  fast(t, p) {
    p = Math.min(1.5, p); // one wild picture must not decide alone
    const f = this.s.failure, a = 2 / 9;
    f.ewm = f.n ? f.ewm * (1 - a) + p * a : p * a;
    // something that has looked a little like spaghetti since the start is part of the scenery
    const base = Math.min(0.25, f.n >= 12 ? f.sum / f.n : 0) + f.extra;
    if (f.ewm < WARN) { f.sum += p; } else f.sum += f.n ? Math.min(p, f.sum / f.n) : 0;
    f.n++;
    f.fast = Math.max(0, Math.min(1, (f.ewm - base) * this.sens('failure')));
    f.hot = f.fast >= 0.95 ? f.hot + 1 : 0;
    f.fastAt = t;
    return this.failure(t);
  }
  /** v: { status: ok|warning|failed, confidence, reason } from the vision model. */
  vision(t, v) {
    const f = this.s.failure, c = Math.max(0, Math.min(1, v.confidence));
    const r = v.status === 'failed' ? 0.6 + 0.4 * c : v.status === 'warning' ? 0.3 + 0.3 * c : 0.1 * (1 - c);
    f.vis.push({ t, r, status: v.status, reason: v.reason || '' }); f.vis = f.vis.slice(-3);
    return this.failure(t);
  }
  /*
   * The two must agree before anything is done to the printer. One alone can only warn, except:
   * the detector is certain several times in a row, or the other one is not there at all.
   */
  failure(t) {
    const f = this.s.failure;
    const vis = f.vis.filter((x) => t - x.t < 420e3), hasV = vis.length > 0, hasF = f.fastAt && t - f.fastAt < 180e3;
    const v = hasV ? vis.slice(-2).reduce((a, x) => a + x.r, 0) / vis.slice(-2).length * (this.sens('failure') < 1 ? this.sens('failure') : 1) : 0, d = hasF ? f.fast : 0;
    let r;
    if (hasV && hasF) {
      const hi = Math.max(v, d), lo = Math.min(v, d);
      r = lo >= WARN ? Math.min(1, hi * 0.7 + lo * 0.5) : f.hot >= 6 ? d : Math.min(ACT - 0.08, hi * 0.8 + lo * 0.2);
    } else if (hasF) r = d;
    else r = vis.length === 3 && vis.every((x) => x.status === 'failed') ? v : Math.min(ACT - 0.08, v);
    const said = vis.filter((x) => x.status !== 'ok').pop();
    f.detail = said && r >= WARN ? said.reason : '';
    return this.level('failure', t, r);
  }
  /** one nozzle picture of the first layer: good | gaps | lifting | not_sticking | unclear */
  firstLayer(t, v) {
    const s = this.s.firstLayer, w = { good: 0, gaps: 0.6, lifting: 1, not_sticking: 1 }[v.adhesion];
    if (w === undefined) return s;
    s.list.push(w * (w ? Math.max(0.5, v.confidence) : 1)); s.list = s.list.slice(-8);
    s.detail = w ? v.reason || '' : s.detail;
    const n = s.list.length, r = n < 3 ? 0 : Math.min(1, s.list.reduce((a, b) => a + b, 0) / n * 1.25 * this.sens('firstLayer'));
    return this.level('firstLayer', t, r);
  }
  /** what: flowing | none | unclear; extruded: mm of filament pushed since the last look */
  flow(t, what, extruded) {
    const s = this.s.runout;
    if (what === 'flowing') s.miss = 0; else if (what === 'none' && extruded >= 5) s.miss++;
    s.detail = s.miss ? 'No plastic is coming out of the nozzle although the printer is feeding filament' : '';
    return this.level('runout', t, s.sensor ? 1 : Math.min(1, s.miss * 0.28 * this.sens('runout')));
  }
  sensor(t, empty) {
    const s = this.s.runout, was = s.sensor; s.sensor = empty;
    if (empty) s.detail = 'The filament sensor is empty';
    return empty || was ? this.level('runout', t, empty ? 1 : 0) : s;
  }
  /** like: how much the nozzle area still looks like the reference (1 = the same) */
  nozzleView(t, like) {
    const s = this.s.nozzle; s.like = like;
    s.off = like < 1 - 0.15 / this.sens('nozzle') ? s.off + 1 : Math.max(0, s.off - 2);
    return this.nozzle(t);
  }
  nozzleBlob(t, yes) { const s = this.s.nozzle; s.blob = yes ? s.blob + 1 : 0; return this.nozzle(t); }
  nozzle(t) {
    const s = this.s.nozzle, a = Math.min(1, s.off * 0.14), b = Math.min(ACT - 0.08, s.blob * 0.22);
    s.detail = a >= WARN ? 'The nozzle does not look the way it should: plastic may be building up on it, or its camera was knocked' : b >= WARN ? 'Plastic seems to be building up on the nozzle' : '';
    return this.level('nozzle', t, a >= WARN && b > 0 ? Math.min(1, a + b) : Math.max(a, b));
  }
  /** problem: '' or a sentence, per camera */
  camera(t, id, problem) {
    const s = this.s.camera;
    if (problem) s.bad[id] = { n: ((s.bad[id] && s.bad[id].n) || 0) + 1, problem }; else delete s.bad[id];
    const worst = Object.values(s.bad).sort((a, b) => b.n - a.n)[0];
    s.detail = worst ? worst.problem : ''; s.which = worst ? Object.keys(s.bad).find((k) => s.bad[k] === worst) : s.which;
    return this.level('camera', t, worst ? Math.min(0.7, worst.n * 0.13) : 0);
  }
  bed(t, objects, reason) { this.s.bed.detail = reason || ''; return this.level('bed', t, objects ? 0.7 : 0); }

  level(k, t, r) {
    const s = this.s[k], was = s.level;
    s.risk = this.checks[k] && this.checks[k].on ? r : 0;
    // easy to go up, slower to come down, so it does not flicker around the line
    s.level = s.risk >= ACT ? 2 : s.risk >= WARN ? Math.max(1, was === 2 && s.risk >= ACT * 0.75 ? 2 : 1) : was && s.risk >= WARN * 0.6 ? 1 : 0;
    s.changed = s.level !== was; s.at = t;
    return s;
  }
  snoozed(k, t) { return this.s[k].snooze > t; }
  /** "It's fine": quiet for a while, and what it saw counts as normal for the rest of this print. */
  fine(k, t, ms) {
    const s = this.s[k]; s.snooze = t + ms; s.level = 0; s.risk = 0;
    if (k === 'failure') { s.extra = Math.min(0.5, s.extra + Math.max(0, s.ewm - WARN * 0.5)); s.ewm = 0; s.vis = []; s.hot = 0; }
    if (k === 'firstLayer') s.list = [];
    if (k === 'runout') s.miss = 0;
    if (k === 'nozzle') { s.off = 0; s.blob = 0; }
  }
}

/** Runs the saved results of a print through the engine again. rows: { t, k, ... } as the monitor wrote them. */
function replay(rows, checks) {
  const e = new Engine(checks), out = [], peak = {}, hits = [];
  for (const r of rows) {
    let s = null, k = r.k;
    if (k === 'fast') { s = e.fast(r.t, r.p); k = 'failure'; } else if (k === 'vision') { s = e.vision(r.t, r); k = 'failure'; } else if (k === 'layer1') { s = e.firstLayer(r.t, r); k = 'firstLayer'; } else if (k === 'flow') { s = e.flow(r.t, r.flow, r.mm); k = 'runout'; } else if (k === 'sensor') { s = e.sensor(r.t, r.empty); k = 'runout'; } else if (k === 'view') { s = e.nozzleView(r.t, r.like); k = 'nozzle'; } else if (k === 'blob') { s = e.nozzleBlob(r.t, r.yes); k = 'nozzle'; } else if (k === 'fine') { e.fine(r.check, r.t, r.ms); continue; } else continue;
    peak[k] = Math.max(peak[k] || 0, s.risk);
    if (s.changed && s.level) hits.push({ t: r.t, check: k, level: s.level, risk: +s.risk.toFixed(2) });
    out.push({ t: r.t, check: k, risk: +s.risk.toFixed(3) });
  }
  return { risks: out, peak, hits };
}
module.exports = { Engine, replay, WARN, ACT };
