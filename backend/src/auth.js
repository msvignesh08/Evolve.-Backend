'use strict';
/**
 * Admin sign-in: ADMIN_PASSWORD, then a device passkey (WebAuthn, ES256, user verification required). No dependencies.
 * Both must pass before a session token is issued. The first sign-in on a fresh server enrols the device's passkey.
 * Passkeys persist like gifts do (Upstash, or a file); with neither they live in memory and must be enrolled again after a restart.
 */
const crypto = require('crypto');
const fs = require('fs');
const config = require('./config');
const logger = require('./logger');
const { HttpError } = require('./errors');
const { sha256Hex, safeEqualHex } = require('./security');

const KV_KEY = 'evolve-admin-passkeys-v1';
const SESSION_MS = 8 * 60 * 60 * 1000;
const file = config.PASSKEY_FILE || (config.GIFTS_FILE ? config.GIFTS_FILE + '.passkeys' : '');
const sha = (b) => crypto.createHash('sha256').update(b).digest();
const tickets = new Map();
const sessions = new Map(); // sha256(token) -> expiry
let creds = [];

const kv = (method, p, body) => fetch(config.GIFTS_KV_URL + p, { method, headers: { Authorization: 'Bearer ' + config.GIFTS_KV_TOKEN }, body, signal: AbortSignal.timeout(10000) }).then((r) => { if (!r.ok) throw new Error('KV ' + r.status); return r.json(); });
const useKv = () => Boolean(config.GIFTS_KV_URL && config.GIFTS_KV_TOKEN);

async function load() {
  try {
    let text = null;
    if (useKv()) { const j = await kv('GET', '/get/' + KV_KEY); text = typeof j.result === 'string' ? j.result : null; }
    else if (file && fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
    if (text) creds = JSON.parse(text).filter((c) => c && typeof c.id === 'string' && typeof c.publicKey === 'string');
  } catch (e) { logger.error('passkeys load failed', { message: String(e && e.message) }); }
}
const ready = load();
async function save() {
  const text = JSON.stringify(creds);
  if (useKv()) await kv('POST', '/set/' + KV_KEY, text);
  else if (file) fs.writeFileSync(file, text);
}

const passwordOk = (pw) => typeof pw === 'string' && config.ADMIN_PASSWORD.length >= 12 && safeEqualHex(sha256Hex(pw), sha256Hex(config.ADMIN_PASSWORD));

function origin(req) {
  if (config.PUBLIC_BASE_URL) return config.PUBLIC_BASE_URL;
  const proto = config.TRUST_PROXY_HOPS > 0 ? String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() : 'http';
  return proto + '://' + req.headers.host;
}

/** Step 1: the password. Returns a one-time challenge for the passkey. */
async function start(req, body) {
  if (config.ADMIN_PASSWORD.length < 12) throw new HttpError(404, 'Not found');
  if (!passwordOk(body && body.password)) throw new HttpError(401, 'Wrong password');
  await ready;
  const ticket = crypto.randomBytes(16).toString('hex');
  const challenge = crypto.randomBytes(32).toString('base64url');
  const mode = creds.length ? 'login' : 'register';
  tickets.set(ticket, { challenge, mode, exp: Date.now() + 120000 });
  return { ticket, mode, challenge, rpId: new URL(origin(req)).hostname, allow: creds.map((c) => c.id), user: sha(config.ADMIN_PASSWORD.slice(0, 0) + 'evolve-admin').toString('base64url') };
}

/** Step 2: the passkey. Returns a session token. */
async function finish(req, body) {
  const t = body && tickets.get(body.ticket);
  if (body) tickets.delete(body.ticket);
  if (!t || t.exp < Date.now()) throw new HttpError(401, 'Sign-in expired, start again');
  const bad = () => new HttpError(401, 'Passkey rejected');
  const o = origin(req);
  let cd, c, ad;
  try { cd = Buffer.from(String(body.clientDataJSON), 'base64url'); c = JSON.parse(cd.toString('utf8')); ad = Buffer.from(String(body.authenticatorData), 'base64url'); } catch (e) { throw bad(); }
  if (c.challenge !== t.challenge || c.origin !== o || c.type !== (t.mode === 'register' ? 'webauthn.create' : 'webauthn.get')) throw bad();
  if (ad.length < 37 || !ad.subarray(0, 32).equals(sha(new URL(o).hostname)) || (ad[32] & 5) !== 5) throw bad(); // right site, user present + verified
  try {
    if (t.mode === 'register') {
      const pub = crypto.createPublicKey({ key: Buffer.from(String(body.publicKey), 'base64url'), format: 'der', type: 'spki' });
      if (pub.asymmetricKeyType !== 'ec' || pub.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw bad();
      await ready;
      if (creds.length) throw bad();
      creds.push({ id: String(body.id), publicKey: String(body.publicKey), added: new Date().toISOString() });
      await save();
    } else {
      const cred = creds.find((x) => x.id === body.id);
      if (!cred) throw bad();
      const key = crypto.createPublicKey({ key: Buffer.from(cred.publicKey, 'base64url'), format: 'der', type: 'spki' });
      if (!crypto.verify('sha256', Buffer.concat([ad, sha(cd)]), key, Buffer.from(String(body.signature), 'base64url'))) throw bad();
    }
  } catch (e) { throw e instanceof HttpError ? e : bad(); }
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(sha256Hex(token), Date.now() + SESSION_MS);
  return { token, expiresInSec: SESSION_MS / 1000 };
}

function validSession(token) {
  const k = sha256Hex(token), exp = sessions.get(k);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(k); return false; }
  return true;
}
const logout = (token) => sessions.delete(sha256Hex(token));
function sweep() { const n = Date.now(); for (const [k, v] of tickets) if (v.exp < n) tickets.delete(k); for (const [k, v] of sessions) if (v < n) sessions.delete(k); }
setInterval(sweep, 60000).unref();

module.exports = { start, finish, validSession, logout, ready, _reset: () => { creds = []; } };
