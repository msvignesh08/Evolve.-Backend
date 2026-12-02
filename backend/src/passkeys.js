'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const logger = require('./logger');
const wa = require('./webauthn');

const KV_KEY = 'evolve:passkeys:v1';
const MAX_KEYS = 5;
let state = { userId: crypto.randomBytes(16).toString('base64url'), credentials: [] };
let loaded = false;
let saving = Promise.resolve();

const backend = () => (config.GIFTS_KV_URL && config.GIFTS_KV_TOKEN ? 'upstash' : (config.PASSKEYS_FILE || config.GIFTS_FILE) ? 'file' : 'memory');
const filePath = () => config.PASSKEYS_FILE || path.join(path.dirname(config.GIFTS_FILE), 'passkeys.json');

async function kv(method, urlPath, body) {
  const res = await fetch(config.GIFTS_KV_URL + urlPath, { method, headers: { Authorization: 'Bearer ' + config.GIFTS_KV_TOKEN }, body, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('KV HTTP ' + res.status);
  return res.json();
}

async function load() {
  try {
    let text = null;
    if (backend() === 'upstash') { const j = await kv('GET', '/get/' + KV_KEY); text = typeof j.result === 'string' ? j.result : null; }
    else if (backend() === 'file' && fs.existsSync(filePath())) text = fs.readFileSync(filePath(), 'utf8');
    if (text) {
      const p = JSON.parse(text);
      if (p && typeof p.userId === 'string' && Array.isArray(p.credentials)) {
        state = { userId: p.userId, credentials: p.credentials.filter((c) => c && typeof c.id === 'string' && typeof c.publicKey === 'string') };
      }
    }
    logger.info('passkeys loaded', { count: state.credentials.length, storage: backend() });
  } catch (e) {
    logger.error('passkeys load failed', { message: String(e && e.message), storage: backend() });
  }
  loaded = true;
}

function persist() {
  const text = JSON.stringify(state);
  saving = saving.then(async () => {
    if (backend() === 'upstash') await kv('POST', '/set/' + KV_KEY, text);
    else if (backend() === 'file') {
      fs.mkdirSync(path.dirname(filePath()), { recursive: true });
      const tmp = filePath() + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, filePath());
    }
  }).catch((e) => logger.error('passkeys save failed', { message: String(e && e.message) }));
  return saving;
}

const challengeKey = () => wa.deriveKey(config.ADMIN_TOKEN, 'evolve-webauthn-challenge-v1');
const sessionKey = () => wa.deriveKey(config.ADMIN_TOKEN, 'evolve-admin-session-v1');

/** Which site the passkey belongs to. Pinned by PUBLIC_BASE_URL when set, else taken from the request (a passkey only ever works for its own site). */
function relyingParty(req) {
  if (config.PUBLIC_BASE_URL) {
    const u = new URL(config.PUBLIC_BASE_URL);
    return { id: u.hostname, origin: u.origin };
  }
  const host = String(req.headers.host || '').toLowerCase();
  if (!/^[a-z0-9.-]{1,253}(:\d{1,5})?$/.test(host)) throw new Error('bad host');
  const id = host.replace(/:\d+$/, '');
  const local = id === 'localhost' || id === '127.0.0.1';
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || Boolean(req.socket && req.socket.encrypted) ? 'https' : 'http';
  if (proto !== 'https' && !local) throw new Error('passkeys need https');
  return { id, origin: proto + '://' + host };
}

const cleanName = (s) => String(s || 'Passkey').replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, 40) || 'Passkey';
const view = (c) => ({ id: c.id, name: c.name, createdAt: c.createdAt, lastUsedAt: c.lastUsedAt || null, alg: c.alg === -257 ? 'RS256' : 'ES256' });

module.exports = {
  init: load,
  flush: () => saving,
  storage: backend,
  count: () => state.credentials.length,
  list: () => state.credentials.map(view),
  reset() { state = { userId: crypto.randomBytes(16).toString('base64url'), credentials: [] }; loaded = true; },
  sessionValid: (token, now) => wa.verifySession(sessionKey(), token, now),

  registrationOptions(req, now) {
    const rp = relyingParty(req);
    if (state.credentials.length >= MAX_KEYS) { const e = new Error('Too many passkeys'); e.status = 409; throw e; }
    return {
      challenge: wa.makeChallenge(challengeKey(), 'reg', now),
      rp: { name: 'Evolve Ops', id: rp.id },
      user: { id: state.userId, name: 'admin', displayName: 'Evolve admin' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      timeout: 60000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: state.credentials.map((c) => ({ type: 'public-key', id: c.id }))
    };
  },

  async finishRegistration(req, body, now) {
    const rp = relyingParty(req);
    if (state.credentials.length >= MAX_KEYS) { const e = new Error('Too many passkeys'); e.status = 409; throw e; }
    if (!body || typeof body.response !== 'object' || body.response === null) throw new Error('bad body');
    const r = wa.verifyRegistration(body.response, { origin: rp.origin, rpId: rp.id }, challengeKey(), now);
    if (state.credentials.some((c) => c.id === r.id)) throw new Error('already registered');
    const cred = { id: r.id, name: cleanName(body.name), publicKey: r.spki, alg: r.alg, signCount: r.signCount, createdAt: new Date(now).toISOString(), lastUsedAt: null };
    state.credentials.push(cred);
    await persist();
    return view(cred);
  },

  loginOptions(req, now) {
    if (!loaded || state.credentials.length === 0) return null;
    const rp = relyingParty(req);
    return {
      challenge: wa.makeChallenge(challengeKey(), 'login', now),
      rpId: rp.id,
      timeout: 60000,
      userVerification: 'required',
      allowCredentials: state.credentials.map((c) => ({ type: 'public-key', id: c.id }))
    };
  },

  /** Returns a session token, or throws. Callers must give the same generic answer for every failure. */
  async finishLogin(req, body, now) {
    const rp = relyingParty(req);
    if (!body || typeof body.id !== 'string' || typeof body.response !== 'object' || body.response === null) throw new Error('bad body');
    const cred = state.credentials.find((c) => c.id === body.id);
    if (!cred) throw new Error('unknown credential');
    const signCount = wa.verifyAssertion(body.response, cred, { origin: rp.origin, rpId: rp.id }, challengeKey(), now);
    cred.signCount = signCount;
    cred.lastUsedAt = new Date(now).toISOString();
    await persist();
    return { session: wa.makeSession(sessionKey(), now), expiresAt: new Date(now + wa.SESSION_TTL_MS).toISOString() };
  },

  async remove(id) {
    const before = state.credentials.length;
    state.credentials = state.credentials.filter((c) => c.id !== id);
    if (state.credentials.length === before) return false;
    await persist();
    return true;
  }
};
