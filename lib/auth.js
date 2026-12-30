/*
 * One user: password and passkeys, sessions, and limits on guessing.
 * VoronCAM is meant to be reachable from the internet, so nothing is served before sign-in
 * except the sign-in page itself, /healthz, and signed alert links that expire.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { writeAtomic, readJson } = require('./store');
const wa = require('./webauthn');

const DAY = 864e5;
const SESSION_MAX = 30 * DAY, SESSION_IDLE = 14 * DAY, FRESH = 10 * 60e3;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(String(pw).normalize('NFKC'), salt, 32, SCRYPT, (e, k) => (e ? no(e) : ok(k))));

function plainIp(ip) { ip = String(ip || ''); return ip.startsWith('::ffff:') ? ip.slice(7) : ip; }
const priv = new net.BlockList();
[['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8], ['169.254.0.0', 16]].forEach(([a, b]) => priv.addSubnet(a, b));
[['fc00::', 7], ['fe80::', 10]].forEach(([a, b]) => priv.addSubnet(a, b, 'ipv6')); priv.addAddress('::1', 'ipv6');
function isPrivate(ip) { ip = plainIp(ip); const v = net.isIP(ip); return v === 4 ? priv.check(ip) : v === 6 ? priv.check(ip, 'ipv6') : false; }

class Refused extends Error { constructor(m, status, retry) { super(m); this.status = status || 401; this.retry = retry; } }

function create(store, log = console.log) {
  const file = path.join(store.dir, 'auth.json'), resetFile = path.join(store.dir, 'reset-login');
  const blank = () => ({ user: null, passkeys: [], sessions: [], events: [], panels: [] });
  let db = Object.assign(blank(), readJson(file, {}));
  const save = () => writeAtomic(file, JSON.stringify(db));
  let setupCode = '';
  function newSetupCode() {
    const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    setupCode = Array.from({ length: 12 }, () => abc[crypto.randomInt(abc.length)]).join('').replace(/(.{4})(?=.)/g, '$1-');
    log('\n============================================\n VoronCAM setup code:  ' + setupCode + '\n Enter it on the web page to create the login.\n============================================\n');
  }
  if (!db.user) newSetupCode();

  /** docker exec voroncam node server.js --reset-login */
  function checkReset() {
    if (!fs.existsSync(resetFile)) return;
    try { fs.unlinkSync(resetFile); } catch (e) { return; }
    db = blank(); note('Login reset from the server', ''); save(); newSetupCode();
  }

  /* ---- who is asking ---- */
  function client(req) {
    const peer = plainIp(req.socket.remoteAddress);
    let ip = peer, https = !!req.socket.encrypted;
    // only a proxy on the private network may speak for someone else, and only its own last entry counts
    if (isPrivate(peer)) {
      const x = String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
      if (net.isIP(plainIp(x))) ip = plainIp(x);
      if (String(req.headers['x-forwarded-proto'] || '').split(',').pop().trim() === 'https') https = true;
    }
    const host = String(req.headers.host || '').toLowerCase();
    let hostname = ''; try { hostname = new URL('http://' + host).hostname; } catch (e) { /* bad host */ }
    let pub = ''; try { pub = new URL(store.cfg.notify.publicUrl).hostname; } catch (e) { /* not set */ }
    return { ip, https, host, hostname, remote: !isPrivate(ip) || (!!pub && pub === hostname) };
  }

  function note(what, ip, bad) {
    db.events.unshift({ t: Date.now(), what, ip, bad: !!bad });
    db.events.length = Math.min(db.events.length, 200);
  }

  /* ---- limits on guessing: per address, and over all addresses for the password ---- */
  const tries = new Map(); // ip -> { n, until }
  let wide = [];
  const bucket = (ip) => (net.isIP(ip) === 6 ? ip.split(':').slice(0, 4).join(':') : ip);
  function gate(ip) {
    const t = tries.get(bucket(ip));
    if (t && t.until > Date.now()) { const s = Math.ceil((t.until - Date.now()) / 1000); throw new Refused('Too many tries. Wait ' + (s > 90 ? Math.ceil(s / 60) + ' minutes' : s + ' seconds') + '.', 429, s); }
  }
  function failed(ip) {
    if (tries.size > 5000) for (const [k, v] of tries) if (v.last < Date.now() - DAY) tries.delete(k);
    if (tries.size > 20000) tries.clear();
    const k = bucket(ip), t = tries.get(k) || { n: 0, until: 0 };
    t.n++; t.last = Date.now();
    if (t.n >= 5) t.until = Date.now() + Math.min(3600e3, 60e3 * 2 ** (t.n - 5));
    tries.set(k, t);
    wide.push(Date.now());
  }
  function wideGate(c) {
    wide = wide.filter((t) => t > Date.now() - 15 * 60e3);
    if (c.remote && wide.length >= 40) throw new Refused('Password sign-in from outside is paused for a while because of many wrong tries. A passkey, or your home network, still works.', 429, 900);
  }

  /* ---- sessions ---- */
  function start(res, c, how, agent) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    db.sessions = db.sessions.filter((s) => s.made > now - SESSION_MAX && s.seen > now - SESSION_IDLE).slice(-19);
    db.sessions.push({ id: sha(token), made: now, seen: now, fresh: now, ip: c.ip, how, agent: String(agent || '').slice(0, 160) });
    tries.delete(bucket(c.ip));
    note('Signed in with ' + how, c.ip); save();
    cookie(res, c, token, SESSION_MAX / 1000);
  }
  function cookie(res, c, v, age) {
    res.setHeader('set-cookie', 'vc_session=' + v + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + Math.floor(age) + (c.https ? '; Secure' : ''));
  }
  function session(req) {
    const m = /(?:^|;\s*)vc_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie || '');
    if (!m || !db.user) return null;
    const id = sha(m[1]), s = db.sessions.find((x) => x.id === id), now = Date.now();
    if (!s || s.made < now - SESSION_MAX || s.seen < now - SESSION_IDLE) return null;
    if (now - s.seen > 5 * 60e3) { s.seen = now; s.ip = client(req).ip; save(); }
    return s;
  }
  const needFresh = (s) => { if (Date.now() - s.fresh > FRESH) throw new Refused('Confirm it is you first', 403); };

  /* ---- password ---- */
  const DUMMY = crypto.randomBytes(16);
  let hashing = 0;
  async function checkPassword(name, pw) {
    if (hashing >= 4) throw new Refused('Busy, try again in a moment', 429, 5);
    hashing++;
    try {
      const u = db.user;
      const k = await scrypt(String(pw || '').slice(0, 1024), u ? Buffer.from(u.salt, 'hex') : DUMMY);
      const good = !!u && crypto.timingSafeEqual(k, Buffer.from(u.hash, 'hex'));
      return good && (name === null || crypto.timingSafeEqual(Buffer.from(sha(String(name).trim().toLowerCase())), Buffer.from(sha(u.name.toLowerCase()))));
    } finally { hashing--; }
  }
  async function hashOf(pw) {
    pw = String(pw || '');
    if (pw.length < 12) throw new Refused('Use at least 12 characters for the password', 400);
    if (pw.length > 1024) throw new Refused('That password is too long', 400);
    if (/^(.)\1+$/.test(pw) || /^(password|voroncam|123456)/i.test(pw)) throw new Refused('That password is too easy to guess', 400);
    const salt = crypto.randomBytes(16);
    return { salt: salt.toString('hex'), hash: (await scrypt(pw, salt)).toString('hex') };
  }

  /* ---- passkey challenges: single use, five minutes ---- */
  const chal = new Map();
  function challenge(kind) {
    const now = Date.now();
    for (const [k, v] of chal) if (v.until < now) chal.delete(k);
    if (chal.size > 2000) chal.delete(chal.keys().next().value);
    const c = crypto.randomBytes(32).toString('base64url');
    chal.set(c, { kind, until: now + 5 * 60e3 });
    return c;
  }
  const take = (kind) => (c) => { const v = chal.get(c); chal.delete(c); return !!v && v.kind === kind && v.until > Date.now(); };
  const rpOk = (h) => !!h && !net.isIP(h.replace(/^\[|\]$/g, '')) && (h.includes('.') || h === 'localhost');

  const passwordAllowed = (c) => !(store.cfg.security.passkeyRemote && c.remote && db.passkeys.length);

  const api = {
    client, session, note, checkReset, needFresh, Refused,
    status(req) {
      const c = client(req), s = session(req);
      return { setup: !db.user, signedIn: !!s, name: s ? db.user.name : undefined, password: passwordAllowed(c),
        passkey: db.passkeys.some((p) => p.rpId === c.hostname), passkeyPossible: c.https && rpOk(c.hostname) };
    },
    async setup(req, res, b) {
      const c = client(req);
      if (db.user) throw new Refused('VoronCAM already has a login', 409);
      gate(c.ip);
      const a = Buffer.from(sha(String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''))), g = Buffer.from(sha(setupCode.replace(/-/g, '')));
      if (!crypto.timingSafeEqual(a, g)) { failed(c.ip); throw new Refused('That is not the setup code. It is in the app\'s log.', 401); }
      const name = String(b.name || '').trim().slice(0, 60);
      if (!name) throw new Refused('Choose a user name', 400);
      const h = await hashOf(b.password);
      if (db.user) throw new Refused('VoronCAM already has a login', 409);
      db.user = Object.assign({ name }, h); setupCode = '';
      note('Login created', c.ip); start(res, c, 'password', req.headers['user-agent']);
    },
    async login(req, res, b) {
      const c = client(req);
      gate(c.ip); wideGate(c);
      if (!passwordAllowed(c)) throw new Refused('From outside your home network, sign in with a passkey', 403);
      if (!(await checkPassword(String(b.name || ''), b.password))) { failed(c.ip); note('Wrong user name or password', c.ip, true); save(); throw new Refused('Wrong user name or password', 401); }
      start(res, c, 'password', req.headers['user-agent']);
    },
    passkeyOptions(req, s) {
      const c = client(req);
      if (s) { // making a new one
        needFresh(s);
        if (!c.https && c.hostname !== 'localhost') throw new Refused('Passkeys need https. Open VoronCAM at its https address first.', 400);
        if (!rpOk(c.hostname)) throw new Refused('Passkeys need a domain name, not an IP address', 400);
        if (!db.user.handle) { db.user.handle = crypto.randomBytes(16).toString('base64url'); save(); }
        return { challenge: challenge('new'), rp: { id: c.hostname, name: 'VoronCAM' }, user: { id: db.user.handle, name: db.user.name, displayName: db.user.name },
          exclude: db.passkeys.filter((p) => p.rpId === c.hostname).map((p) => p.id) };
      }
      gate(c.ip);
      return { challenge: challenge('login'), rpId: c.hostname };
    },
    passkeyAdd(req, s, b) {
      needFresh(s);
      const c = client(req);
      if (db.passkeys.length >= 20) throw new Refused('Remove an old passkey first', 400);
      let p;
      try { p = wa.verifyRegistration(b, c.hostname, take('new')); } catch (e) { throw new Refused('The passkey was not saved: ' + e.message, 400); }
      if (db.passkeys.some((x) => x.id === p.id)) throw new Refused('That passkey is already here', 409);
      db.passkeys.push(Object.assign(p, { name: String(b.name || '').trim().slice(0, 40) || 'Passkey', made: Date.now(), used: 0 }));
      note('Passkey added', c.ip); save();
    },
    passkeyLogin(req, res, b) {
      const c = client(req);
      gate(c.ip);
      const p = db.passkeys.find((x) => x.id === String(b.id || ''));
      try {
        if (!p || !db.user) throw new Error('this passkey is not known here');
        p.count = wa.verifyLogin(b, p, take('login'));
      } catch (e) { failed(c.ip); note('Passkey refused', c.ip, true); save(); throw new Refused('Not signed in: ' + e.message, 401); }
      p.used = Date.now();
      const s = session(req);
      if (s) { s.fresh = Date.now(); save(); } else start(res, c, 'passkey', req.headers['user-agent']);
    },
    async confirm(req, s, b) {
      const c = client(req);
      gate(c.ip); wideGate(c);
      if (!passwordAllowed(c)) throw new Refused('Use your passkey to confirm', 403);
      if (!(await checkPassword(null, b.password))) { failed(c.ip); note('Wrong password while confirming', c.ip, true); save(); throw new Refused('Wrong password', 401); }
      s.fresh = Date.now(); save();
    },
    async setPassword(req, s, b) {
      needFresh(s);
      const h = await hashOf(b.password);
      Object.assign(db.user, h);
      db.sessions = db.sessions.filter((x) => x === s);
      note('Password changed, other devices signed out', client(req).ip); save();
    },
    passkeyRemove(req, s, id) {
      needFresh(s);
      db.passkeys = db.passkeys.filter((p) => p.id !== id);
      note('Passkey removed', client(req).ip); save();
    },
    /* Wall panels: a key of their own instead of a cookie, because a panel shows this page inside another one.
       It works on the home network only, and cannot change settings or logins. */
    panelNew(req, s, name) {
      needFresh(s);
      if (db.panels.length >= 10) throw new Refused('Remove an old panel first', 400);
      const key = crypto.randomBytes(32).toString('base64url');
      db.panels.push({ id: sha(key), name: String(name || '').trim().slice(0, 40) || 'Panel', made: Date.now(), used: 0 });
      note('Panel link made', client(req).ip); save(); return key;
    },
    panelRemove(req, id) { db.panels = db.panels.filter((p) => p.id.slice(0, 12) !== id); note('Panel link removed', client(req).ip); save(); },
    panel(req, url) {
      const c = client(req); if (c.remote || !db.user) return null;
      const m = /^Panel ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
      let p = null;
      if (m) { const id = sha(m[1]); p = db.panels.find((x) => x.id === id); } else {
        const q = /^([a-f0-9]{12})\.(\d{13})\.([\w-]{32})$/.exec(url.searchParams.get('t') || ''); // pictures and video cannot send a header
        if (q && +q[2] > Date.now() && store.checkSign('ticket|' + q[1] + '|' + q[2], q[3])) p = db.panels.find((x) => x.id.slice(0, 12) === q[1]);
        if (p) return { kind: 'panel', ticket: true, panel: p };
      }
      if (!p) return null;
      if (Date.now() - p.used > 600e3) { p.used = Date.now(); save(); }
      const id = p.id.slice(0, 12), exp = Date.now() + 12 * 3600e3;
      return { kind: 'panel', panel: p, newTicket: () => id + '.' + exp + '.' + store.sign('ticket|' + id + '|' + exp) };
    },
    logout(req, res, s) { db.sessions = db.sessions.filter((x) => x !== s); save(); cookie(res, client(req), '', 0); },
    endSession(s, id) { db.sessions = db.sessions.filter((x) => (id === 'others' ? x === s : x.id.slice(0, 12) !== id)); save(); },
    overview(req, s) {
      const c = client(req);
      return { name: db.user.name, fresh: Date.now() - s.fresh < FRESH, you: { ip: c.ip, remote: c.remote, https: c.https, host: c.hostname },
        passkeys: db.passkeys.map((p) => ({ id: p.id, name: p.name, made: p.made, used: p.used, host: p.rpId })),
        sessions: db.sessions.map((x) => ({ id: x.id.slice(0, 12), made: x.made, seen: x.seen, ip: x.ip, how: x.how, agent: x.agent, me: x === s })).reverse(),
        panels: db.panels.map((p) => ({ id: p.id.slice(0, 12), name: p.name, made: p.made, used: p.used })), events: db.events.slice(0, 60) };
    },
    _setupCode: () => setupCode,
  };
  return api;
}
module.exports = { create, isPrivate, Refused };
