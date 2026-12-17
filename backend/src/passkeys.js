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
  loadPinned(); // pinned passkeys never depend on the storage being reachable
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

/** Writes the stored passkeys. Resolves only when the data is really saved; rejects if it could not be. */
function persist() {
  const text = JSON.stringify(state);
  const write = async () => {
    if (backend() === 'upstash') {
      const j = await kv('POST', '/set/' + KV_KEY, text);
      if (!j || j.result !== 'OK') throw new Error('KV did not confirm the save');
    } else if (backend() === 'file') {
      fs.mkdirSync(path.dirname(filePath()), { recursive: true });
      const tmp = filePath() + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, filePath());
    }
  };
  const run = saving.catch(() => {}).then(write);
  saving = run.catch((e) => logger.error('passkeys save failed', { message: String(e && e.message) }));
  return run;
}

// ---------- passkeys pinned in the environment (always permanent) ----------
let pinned = [];
function loadPinned() {
  pinned = [];
  if (!config.ADMIN_PASSKEYS) return;
  try {
    const arr = JSON.parse(config.ADMIN_PASSKEYS);
    if (!Array.isArray(arr)) throw new Error('not a list');
    for (const c of arr.slice(0, 10)) {
      if (!c || typeof c.id !== 'string' || !/^[A-Za-z0-9_-]{16,1400}$/.test(c.id) || typeof c.publicKey !== 'string') continue;
      try { crypto.createPublicKey({ key: Buffer.from(c.publicKey, 'base64'), format: 'der', type: 'spki' }); } catch (e) { continue; }
      pinned.push({ id: c.id, name: cleanName(c.name), publicKey: c.publicKey, alg: c.alg === -257 ? -257 : -7, signCount: Number(c.signCount) > 0 ? Number(c.signCount) : 0, createdAt: typeof c.createdAt === 'string' ? c.createdAt.slice(0, 40) : new Date(0).toISOString(), lastUsedAt: null });
    }
    logger.info('passkeys pinned from ADMIN_PASSKEYS', { count: pinned.length });
  } catch (e) {
    logger.error('ADMIN_PASSKEYS is not valid JSON and was ignored', { message: String(e && e.message) });
  }
}
const all = () => [...pinned, ...state.credentials.filter((c) => !pinned.some((p) => p.id === c.id))];
const isPinned = (c) => pinned.some((p) => p.id === c.id);
const isDurable = (c) => isPinned(c) || backend() !== 'memory';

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
const view = (c) => ({ id: c.id, name: c.name, createdAt: c.createdAt, lastUsedAt: c.lastUsedAt || null, alg: c.alg === -257 ? 'RS256' : 'ES256', pinned: isPinned(c), durable: isDurable(c) });

module.exports = {
  init: load,
  flush: () => saving,
  storage: backend,
  count: () => all().length,
  list: () => all().map(view),
  /** How many passkeys would be lost by a restart. */
  atRisk: () => all().filter((c) => !isDurable(c)).length,
  /** The value for the ADMIN_PASSKEYS setting on Render: public keys only. */
  exportJson: () => JSON.stringify(all().map((c) => ({ id: c.id, name: c.name, publicKey: c.publicKey, alg: c.alg, signCount: c.signCount || 0, createdAt: c.createdAt }))),
  reset() { state = { userId: crypto.randomBytes(16).toString('base64url'), credentials: [] }; pinned = []; loaded = true; },
  sessionValid: (token, now) => wa.verifySession(sessionKey(), token, now),

  registrationOptions(req, now) {
    const rp = relyingParty(req);
    if (all().length >= MAX_KEYS) { const e = new Error('Too many passkeys'); e.status = 409; throw e; }
    return {
      challenge: wa.makeChallenge(challengeKey(), 'reg', now),
      rp: { name: 'Evolve Ops', id: rp.id },
      user: { id: state.userId, name: 'admin', displayName: 'Evolve admin' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      timeout: 60000,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: all().map((c) => ({ type: 'public-key', id: c.id }))
    };
  },

  async finishRegistration(req, body, now) {
    const rp = relyingParty(req);
    if (all().length >= MAX_KEYS) { const e = new Error('Too many passkeys'); e.status = 409; throw e; }
    if (!body || typeof body.response !== 'object' || body.response === null) throw new Error('bad body');
    const r = wa.verifyRegistration(body.response, { origin: rp.origin, rpId: rp.id }, challengeKey(), now);
    if (all().some((c) => c.id === r.id)) throw new Error('already registered');
    const cred = { id: r.id, name: cleanName(body.name), publicKey: r.spki, alg: r.alg, signCount: r.signCount, createdAt: new Date(now).toISOString(), lastUsedAt: null };
    state.credentials.push(cred);
    try {
      await persist();
    } catch (e) {
      // Never tell the admin a passkey is saved when it is not.
      state.credentials = state.credentials.filter((c) => c.id !== cred.id);
      const err = new Error('The passkey could not be saved. Check the server storage settings and try again.');
      err.status = 503;
      throw err;
    }
    return view(cred);
  },

  loginOptions(req, now) {
    if (!loaded || all().length === 0) return null;
    const rp = relyingParty(req);
    return {
      challenge: wa.makeChallenge(challengeKey(), 'login', now),
      rpId: rp.id,
      timeout: 60000,
      userVerification: 'required',
      allowCredentials: all().map((c) => ({ type: 'public-key', id: c.id }))
    };
  },

  /** Returns a session token, or throws. Callers must give the same generic answer for every failure. */
  async finishLogin(req, body, now) {
    const rp = relyingParty(req);
    if (!body || typeof body.id !== 'string' || typeof body.response !== 'object' || body.response === null) throw new Error('bad body');
    const cred = all().find((c) => c.id === body.id);
    if (!cred) throw new Error('unknown credential');
    const signCount = wa.verifyAssertion(body.response, cred, { origin: rp.origin, rpId: rp.id }, challengeKey(), now);
    cred.signCount = signCount;
    cred.lastUsedAt = new Date(now).toISOString();
    await persist().catch(() => {}); // a failed counter update must not lock the admin out
    return { session: wa.makeSession(sessionKey(), now), expiresAt: new Date(now + wa.SESSION_TTL_MS).toISOString() };
  },

  /** true = removed, false = not found, 'pinned' = it lives in ADMIN_PASSKEYS and must be removed there. */
  async remove(id) {
    if (pinned.some((c) => c.id === id)) return 'pinned';
    const before = state.credentials.length;
    state.credentials = state.credentials.filter((c) => c.id !== id);
    if (state.credentials.length === before) return false;
    await persist();
    return true;
  }
};
