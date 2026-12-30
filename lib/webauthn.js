/*
 * Passkeys (WebAuthn), the parts one user needs: ES256, EdDSA and RS256 keys, no attestation.
 * Follows the checks of W3C WebAuthn Level 2, sections 7.1 (registering) and 7.2 (signing in).
 */
'use strict';
const crypto = require('crypto');

/** Small CBOR reader: only what authenticators send. Returns [value, next offset]. */
function cbor(buf, at = 0, depth = 0) {
  if (depth > 8 || at >= buf.length) throw new Error('bad CBOR');
  const major = buf[at] >> 5, info = buf[at] & 31;
  let n = info, p = at + 1;
  if (info === 24) { n = buf.readUInt8(p); p += 1; } else if (info === 25) { n = buf.readUInt16BE(p); p += 2; } else if (info === 26) { n = buf.readUInt32BE(p); p += 4; } else if (info > 26) throw new Error('bad CBOR length');
  if (major === 0) return [n, p];
  if (major === 1) return [-1 - n, p];
  if (major === 2 || major === 3) {
    if (p + n > buf.length) throw new Error('bad CBOR');
    const s = buf.subarray(p, p + n);
    return [major === 2 ? s : s.toString('utf8'), p + n];
  }
  if (major === 4) { const a = []; for (let i = 0; i < n; i++) { const r = cbor(buf, p, depth + 1); a.push(r[0]); p = r[1]; } return [a, p]; }
  if (major === 5) { const m = new Map(); for (let i = 0; i < n; i++) { const k = cbor(buf, p, depth + 1), v = cbor(buf, k[1], depth + 1); m.set(k[0], v[0]); p = v[1]; } return [m, p]; }
  if (major === 7 && info >= 20 && info <= 22) return [[false, true, null][info - 20], p];
  throw new Error('bad CBOR type');
}

function coseToJwk(m) {
  const b = (v) => { if (!Buffer.isBuffer(v)) throw new Error('bad key'); return v.toString('base64url'); };
  const kty = m.get(1), alg = m.get(3);
  if (kty === 2 && alg === -7 && m.get(-1) === 1) return { alg, jwk: { kty: 'EC', crv: 'P-256', x: b(m.get(-2)), y: b(m.get(-3)) } };
  if (kty === 1 && alg === -8 && m.get(-1) === 6) return { alg, jwk: { kty: 'OKP', crv: 'Ed25519', x: b(m.get(-2)) } };
  if (kty === 3 && alg === -257) return { alg, jwk: { kty: 'RSA', n: b(m.get(-1)), e: b(m.get(-2)) } };
  throw new Error('This passkey uses a key type that is not supported');
}

function authData(buf) {
  if (buf.length < 37) throw new Error('bad authenticator data');
  const flags = buf[32];
  const out = { rpIdHash: buf.subarray(0, 32), up: !!(flags & 1), uv: !!(flags & 4), at: !!(flags & 64), count: buf.readUInt32BE(33) };
  if (out.at) {
    const len = buf.readUInt16BE(53);
    if (len < 1 || len > 1023 || 55 + len > buf.length) throw new Error('bad credential id');
    out.credId = buf.subarray(55, 55 + len);
    out.key = coseToJwk(cbor(buf, 55 + len)[0]);
  }
  return out;
}

const sha = (d) => crypto.createHash('sha256').update(d).digest();
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/** The page's own word on what was signed: type, challenge and origin must all fit. */
function clientData(raw, type, rpId, takeChallenge) {
  const c = JSON.parse(raw.toString('utf8'));
  if (c.type !== type) throw new Error('wrong passkey step');
  if (c.crossOrigin === true) throw new Error('passkeys are not accepted inside another site');
  const o = new URL(c.origin);
  if (o.protocol !== 'https:' && o.hostname !== 'localhost') throw new Error('passkeys need https');
  if (o.hostname !== rpId) throw new Error('this passkey belongs to another address');
  if (!takeChallenge(String(c.challenge))) throw new Error('that took too long, please try again');
}

/** resp: { id, clientDataJSON, attestationObject } in base64url */
function verifyRegistration(resp, rpId, takeChallenge) {
  const b = (s) => Buffer.from(String(s || ''), 'base64url');
  clientData(b(resp.clientDataJSON), 'webauthn.create', rpId, takeChallenge);
  const a = authData(cbor(b(resp.attestationObject))[0].get('authData'));
  if (!same(a.rpIdHash, sha(rpId))) throw new Error('this passkey belongs to another address');
  if (!a.up || !a.uv) throw new Error('the device did not confirm it was you');
  if (!a.credId) throw new Error('no passkey was made');
  return { id: a.credId.toString('base64url'), jwk: a.key.jwk, alg: a.key.alg, count: a.count, rpId };
}

/** cred: what verifyRegistration returned. Returns the new signature counter. */
function verifyLogin(resp, cred, takeChallenge) {
  const b = (s) => Buffer.from(String(s || ''), 'base64url');
  const cd = b(resp.clientDataJSON), ad = b(resp.authenticatorData);
  clientData(cd, 'webauthn.get', cred.rpId, takeChallenge);
  const a = authData(ad);
  if (!same(a.rpIdHash, sha(cred.rpId))) throw new Error('this passkey belongs to another address');
  if (!a.up || !a.uv) throw new Error('the device did not confirm it was you');
  const key = crypto.createPublicKey({ key: cred.jwk, format: 'jwk' });
  if (!crypto.verify(cred.alg === -8 ? null : 'sha256', Buffer.concat([ad, sha(cd)]), key, b(resp.signature))) throw new Error('the passkey signature is wrong');
  if ((a.count || cred.count) && a.count <= cred.count) throw new Error('this passkey may have been copied, so it was refused');
  return a.count;
}
module.exports = { verifyRegistration, verifyLogin, cbor };
