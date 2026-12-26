'use strict';
/**
 * Passkey (WebAuthn) verification for the admin console, using only Node's crypto. Supports ES256 and RS256 keys, no attestation
 * (we trust the key because an already signed-in admin registers it), user verification required, one-time stateless challenges
 * and signed admin sessions.
 */
const crypto = require('crypto');
const cbor = require('./cbor');

const B64U = /^[A-Za-z0-9_-]*$/;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const enc = (buf) => Buffer.from(buf).toString('base64url');

/** Strict base64url decode: only the url-safe alphabet and a length limit. */
function dec(s, maxBytes) {
  if (typeof s !== 'string' || !B64U.test(s) || s.length > Math.ceil(((maxBytes || 4096) * 4) / 3) + 4) throw new Error('bad base64url');
  return Buffer.from(s, 'base64url');
}

const deriveKey = (secret, label) => crypto.createHmac('sha256', String(secret)).update(label).digest();
const mac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const eq = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

// ---------- challenges: nonce + expiry + MAC, so no state is needed to issue them; used ones are remembered until they expire ----------
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const usedNonces = new Map();

function makeChallenge(key, purpose, now) {
  const nonce = crypto.randomBytes(16);
  const exp = Buffer.alloc(8);
  exp.writeBigUInt64BE(BigInt(now + CHALLENGE_TTL_MS));
  const tag = mac(key, Buffer.concat([Buffer.from(purpose), nonce, exp])).subarray(0, 16);
  return enc(Buffer.concat([nonce, exp, tag]));
}

/** Returns the nonce hex when the challenge is genuine, current and unused, else null. Call consumeChallenge after the whole check passes. */
function checkChallenge(key, purpose, challenge, now) {
  let raw;
  try { raw = dec(challenge, 64); } catch (e) { return null; }
  if (raw.length !== 40) return null;
  const nonce = raw.subarray(0, 16);
  const exp = raw.subarray(16, 24);
  const tag = raw.subarray(24, 40);
  if (!eq(tag, mac(key, Buffer.concat([Buffer.from(purpose), nonce, exp])).subarray(0, 16))) return null;
  if (BigInt(now) > exp.readBigUInt64BE(0)) return null;
  const id = nonce.toString('hex');
  return usedNonces.has(id) ? null : id;
}

function consumeChallenge(nonceHex, now) {
  for (const [k, exp] of usedNonces) if (exp < now) usedNonces.delete(k);
  if (usedNonces.size > 5000) usedNonces.clear();
  usedNonces.set(nonceHex, now + CHALLENGE_TTL_MS + 60000);
}

// ---------- admin sessions: signed, expiring, tied to ADMIN_TOKEN (changing the token signs everyone out) ----------
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function makeSession(key, now, extra) {
  const body = enc(JSON.stringify(Object.assign({ v: 1, iat: now, exp: now + SESSION_TTL_MS, n: crypto.randomBytes(8).toString('hex') }, extra || {})));
  return 's1.' + body + '.' + enc(mac(key, 's1.' + body));
}

function verifySession(key, token, now) {
  if (typeof token !== 'string' || token.length > 512 || !token.startsWith('s1.')) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || !B64U.test(parts[1]) || !B64U.test(parts[2])) return false;
  let given;
  try { given = Buffer.from(parts[2], 'base64url'); } catch (e) { return false; }
  if (!eq(given, mac(key, 's1.' + parts[1]))) return false;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return p && p.v === 1 && Number.isFinite(p.exp) && p.exp > now && Number.isFinite(p.iat) && p.iat <= now + 60000;
  } catch (e) { return false; }
}

// ---------- parsing ----------
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

function parseClientData(clientDataJSON, type, expect) {
  const raw = dec(clientDataJSON, 4096);
  let cd;
  try { cd = JSON.parse(raw.toString('utf8')); } catch (e) { throw new Error('bad clientData'); }
  if (!cd || cd.type !== type) throw new Error('wrong type');
  if (cd.origin !== expect.origin) throw new Error('wrong origin');
  if (cd.crossOrigin === true) throw new Error('cross-origin');
  return { raw, challenge: cd.challenge };
}

function checkAuthData(authData, rpId, needAttested) {
  if (authData.length < 37) throw new Error('authData too short');
  if (!eq(authData.subarray(0, 32), sha256(Buffer.from(rpId, 'utf8')))) throw new Error('wrong rpId');
  const flags = authData[32];
  if (!(flags & FLAG_UP)) throw new Error('user not present');
  if (!(flags & FLAG_UV)) throw new Error('user not verified');
  if (needAttested && !(flags & FLAG_AT)) throw new Error('no credential data');
  return { flags, signCount: authData.readUInt32BE(33) };
}

/** COSE public key -> SPKI DER (base64) and algorithm. ES256 (P-256) and RS256 (2048 bits or more) only. */
function coseToSpki(map) {
  if (!(map instanceof Map)) throw new Error('bad key');
  const kty = map.get(1);
  const alg = map.get(3);
  let jwk;
  if (kty === 2 && alg === -7) {
    const x = map.get(-2); const y = map.get(-3);
    if (map.get(-1) !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new Error('bad EC key');
    jwk = { kty: 'EC', crv: 'P-256', x: enc(x), y: enc(y) };
  } else if (kty === 3 && alg === -257) {
    const n = map.get(-1); const e = map.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256 || n.length > 1024 || e.length > 8) throw new Error('bad RSA key');
    jwk = { kty: 'RSA', n: enc(n), e: enc(e) };
  } else throw new Error('unsupported key type');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' }); // throws if the point is not on the curve
  return { spki: key.export({ type: 'spki', format: 'der' }).toString('base64'), alg };
}

/**
 * Checks a new credential. challengeKey/now are used for the one-time challenge. Returns { id, spki, alg, signCount }.
 */
function verifyRegistration(resp, expect, challengeKey, now) {
  const cd = parseClientData(resp.clientDataJSON, 'webauthn.create', expect);
  const nonce = checkChallenge(challengeKey, 'reg', cd.challenge, now);
  if (!nonce) throw new Error('bad challenge');
  const att = cbor.decodeFirst(dec(resp.attestationObject, 8192)).value;
  if (!(att instanceof Map)) throw new Error('bad attestation');
  const authData = att.get('authData');
  if (!Buffer.isBuffer(authData)) throw new Error('no authData');
  const { signCount } = checkAuthData(authData, expect.rpId, true);
  if (authData.length < 55) throw new Error('no credential data');
  const idLen = authData.readUInt16BE(53);
  if (idLen < 16 || idLen > 1023 || 55 + idLen >= authData.length) throw new Error('bad credential id');
  const id = authData.subarray(55, 55 + idLen);
  const cose = cbor.decodeFirst(authData, 55 + idLen).value;
  const { spki, alg } = coseToSpki(cose);
  consumeChallenge(nonce, now);
  return { id: enc(id), spki, alg, signCount };
}

/** Checks a login. cred = { publicKey (SPKI base64), signCount }. Returns the new signCount. */
function verifyAssertion(resp, cred, expect, challengeKey, now) {
  const cd = parseClientData(resp.clientDataJSON, 'webauthn.get', expect);
  const nonce = checkChallenge(challengeKey, 'login', cd.challenge, now);
  if (!nonce) throw new Error('bad challenge');
  const authData = dec(resp.authenticatorData, 1024);
  const { signCount } = checkAuthData(authData, expect.rpId, false);
  const signature = dec(resp.signature, 1024);
  const key = crypto.createPublicKey({ key: Buffer.from(cred.publicKey, 'base64'), format: 'der', type: 'spki' });
  const signed = Buffer.concat([authData, sha256(cd.raw)]);
  if (!crypto.verify('sha256', signed, key, signature)) throw new Error('bad signature');
  // A counter that did not go up means the key may have been cloned.
  if ((cred.signCount > 0 || signCount > 0) && signCount <= cred.signCount) throw new Error('counter went back');
  consumeChallenge(nonce, now);
  return signCount;
}

module.exports = { enc, dec, deriveKey, makeChallenge, checkChallenge, consumeChallenge, makeSession, verifySession, verifyRegistration, verifyAssertion, SESSION_TTL_MS, CHALLENGE_TTL_MS };
