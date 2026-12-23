'use strict';
/** Passkey login for the admin console, tested against a simulated authenticator (keys, CBOR and signatures built here). */
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.ADMIN_LIMIT_PER_MIN = '12';
process.env.ADMIN_TOKEN = 'passkey-test-admin-token-0123456789';
const assert = require('assert');
const crypto = require('crypto');
const { server } = require('./server');
const passkeys = require('./src/passkeys');
const cbor = require('./src/cbor');
const wa = require('./src/webauthn');

// ---- a tiny CBOR encoder for the test authenticator ----
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b;
}
function enc(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') { const b = Buffer.from(v); return Buffer.concat([head(3, b.length), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [enc(k), enc(x)])]);
  throw new Error('enc');
}
const b64u = (b) => Buffer.from(b).toString('base64url');
const sha = (b) => crypto.createHash('sha256').update(b).digest();

let port, base, origin, rpId;
async function api(method, path, body, headers) {
  const res = await fetch(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await res.json(); } catch (e) { /* none */ }
  return { status: res.status, json };
}
const adminH = { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN };

/** A software authenticator. alg -7 = ES256, -257 = RS256. */
function makeAuthenticator(alg) {
  const kp = alg === -7 ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credId = crypto.randomBytes(32);
  let counter = 0;
  const jwk = kp.publicKey.export({ format: 'jwk' });
  const cose = alg === -7
    ? new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]])
    : new Map([[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]);
  const authData = (flags, withCred, rp) => {
    const c = Buffer.alloc(4); c.writeUInt32BE(counter);
    const parts = [sha(Buffer.from(rp || rpId)), Buffer.from([flags]), c];
    if (withCred) { const l = Buffer.alloc(2); l.writeUInt16BE(credId.length); parts.push(Buffer.alloc(16), l, credId, enc(cose)); }
    return Buffer.concat(parts);
  };
  return {
    id: b64u(credId),
    register(challenge, o) {
      o = o || {};
      const cd = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin: o.origin || origin, crossOrigin: false }));
      const ad = authData(o.flags === undefined ? 0x45 : o.flags, true, o.rp);
      const att = enc(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', ad]]));
      return { id: b64u(credId), response: { clientDataJSON: b64u(cd), attestationObject: b64u(att) } };
    },
    login(challenge, o) {
      o = o || {};
      if (o.counter !== undefined) counter = o.counter; else counter += 1;
      const cd = Buffer.from(JSON.stringify({ type: o.type || 'webauthn.get', challenge, origin: o.origin || origin }));
      const ad = authData(o.flags === undefined ? 0x05 : o.flags, false, o.rp);
      const key = o.signWith || kp.privateKey;
      const sig = crypto.sign('sha256', Buffer.concat([ad, sha(cd)]), key);
      return { id: b64u(credId), response: { clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(sig) } };
    }
  };
}

async function main() {
  // ---- CBOR reader: good and hostile input ----
  assert.deepStrictEqual(cbor.decodeFirst(enc(new Map([['a', 1], [-2, Buffer.from('xy')]]))).value, new Map([['a', 1], [-2, Buffer.from('xy')]]));
  for (const bad of [Buffer.from([0xbf]), Buffer.from([0x5a, 0xff, 0xff, 0xff, 0xff]), Buffer.from([0x9b, 0, 0, 0, 0, 0, 0, 0, 1]), Buffer.concat([Buffer.alloc(40, 0x81), Buffer.from([0])]), Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02]), Buffer.from([0xf9, 0, 0]), Buffer.alloc(0), Buffer.from([0x78])]) {
    assert.throws(() => cbor.decodeFirst(bad), /cbor/, 'hostile CBOR is refused: ' + bad.toString('hex').slice(0, 20));
  }

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port; base = 'http://127.0.0.1:' + port; origin = base; rpId = '127.0.0.1';
  passkeys.reset();

  // ---- nothing registered yet ----
  let r = await api('GET', '/admin/api/passkey/status');
  assert.strictEqual(r.json.available, false);
  assert.strictEqual((await api('POST', '/admin/api/passkey/login/options', {})).status, 404);
  assert.strictEqual((await api('POST', '/admin/api/passkey/register/options', {})).status, 401, 'registering needs an admin');
  assert.strictEqual((await api('GET', '/admin/api/passkeys')).status, 401);

  // ---- register an ES256 passkey ----
  const es = makeAuthenticator(-7);
  r = await api('POST', '/admin/api/passkey/register/options', {}, adminH);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.rp.id, rpId);
  assert.strictEqual(r.json.authenticatorSelection.userVerification, 'required');
  assert.strictEqual(r.json.attestation, 'none');
  const regChallenge = r.json.challenge;

  const attempts = [
    ['wrong origin', es.register(regChallenge, { origin: 'https://evil.example' })],
    ['wrong site hash', es.register(regChallenge, { rp: 'evil.example' })],
    ['no user verification', es.register(regChallenge, { flags: 0x41 })],
    ['no credential data', es.register(regChallenge, { flags: 0x05 })],
    ['forged challenge', es.register(b64u(crypto.randomBytes(40)))]
  ];
  for (const [name, body] of attempts) {
    r = await api('POST', '/admin/api/passkey/register/verify', Object.assign({ name: 'x' }, body), adminH);
    assert.strictEqual(r.status, 400, name + ' must be refused, got ' + r.status);
  }
  assert.strictEqual(passkeys.count(), 0);
  r = await api('POST', '/admin/api/passkey/register/verify', Object.assign({ name: 'Laptop <b>Hello</b>' }, es.register(regChallenge)), adminH);
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  assert.strictEqual(r.json.passkey.name, 'Laptop bHellob', 'names are cleaned');
  assert.strictEqual(passkeys.count(), 1);
  r = await api('POST', '/admin/api/passkey/register/verify', Object.assign({ name: 'again' }, es.register(regChallenge)), adminH);
  assert.strictEqual(r.status, 400, 'a challenge works once');

  // ---- login ----
  r = await api('GET', '/admin/api/passkey/status');
  assert.strictEqual(r.json.available, true);
  const login = async (auth, o) => {
    const opt = await api('POST', '/admin/api/passkey/login/options', {});
    assert.strictEqual(opt.status, 200);
    assert.strictEqual(opt.json.allowCredentials.length, 1);
    assert.strictEqual(opt.json.userVerification, 'required');
    return api('POST', '/admin/api/passkey/login/verify', auth.login(opt.json.challenge, o));
  };
  r = await login(es);
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  const session = r.json.session;
  assert.ok(/^s1\.[\w-]+\.[\w-]+$/.test(session));
  r = await api('GET', '/admin/api/stats', undefined, { Authorization: 'Bearer ' + session });
  assert.strictEqual(r.status, 200, 'a passkey session opens the console');
  assert.strictEqual(r.json.health.passkeys, 1);
  assert.strictEqual((await api('GET', '/admin/api/passkeys', undefined, { Authorization: 'Bearer ' + session })).json.passkeys.length, 1);
  assert.strictEqual((await api('GET', '/admin/api/rooms', undefined, { Authorization: 'Bearer ' + session })).status, 200);
  // gifts ask again: a session alone is not enough, a fresh passkey sign-in unlocks them
  assert.strictEqual((await api('GET', '/admin/api/gifts', undefined, { Authorization: 'Bearer ' + session })).status, 403);
  const un = await api('POST', '/admin/api/unlock', { passkey: true }, { Authorization: 'Bearer ' + session });
  assert.strictEqual(un.status, 200);
  assert.strictEqual((await api('GET', '/admin/api/gifts', undefined, { Authorization: 'Bearer ' + session, 'X-Unlock': un.json.token })).status, 200);

  // ---- permanence over HTTP: memory storage is flagged, and the export gives the value for Render ----
  const sess = { Authorization: 'Bearer ' + session };
  r = await api('GET', '/admin/api/passkeys', undefined, sess);
  assert.strictEqual(r.json.storage, 'memory'); assert.strictEqual(r.json.atRisk, 1);
  assert.strictEqual(r.json.passkeys[0].durable, false); assert.strictEqual(r.json.passkeys[0].pinned, false);
  r = await api('GET', '/admin/api/stats', undefined, sess);
  assert.strictEqual(r.json.health.passkeysAtRisk, 1);
  assert.strictEqual((await api('GET', '/admin/api/passkeys/export')).status, 401, 'export needs an admin');
  r = await api('GET', '/admin/api/passkeys/export', undefined, sess);
  assert.strictEqual(r.status, 200);
  const exp = JSON.parse(r.json.value);
  assert.strictEqual(exp.length, 1); assert.strictEqual(exp[0].id, es.id);
  assert.ok(!/privateKey|private/i.test(r.json.value), 'only public keys are exported');

  // ---- attacks on login (each uses its own client IP via the failure limiter, so keep them under the limit) ----
  const rogue = makeAuthenticator(-7);
  const bad = [
    ['replayed challenge', async () => { const o = await api('POST', '/admin/api/passkey/login/options', {}); const a = es.login(o.json.challenge); await api('POST', '/admin/api/passkey/login/verify', a); es.login; return api('POST', '/admin/api/passkey/login/verify', a); }],
    ['unknown credential', () => login(rogue)],
    ['signature by another key', () => login(es, { signWith: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey })],
    ['wrong origin', () => login(es, { origin: 'https://evil.example' })],
    ['wrong site hash', () => login(es, { rp: 'evil.example' })],
    ['no user verification', () => login(es, { flags: 0x01 })],
    ['registration type used as login', () => login(es, { type: 'webauthn.create' })],
    ['counter going back', () => login(es, { counter: 0 })],
  ];
  for (const [name, run] of bad) {
    r = await run();
    assert.strictEqual(r.status, 401, name + ' must be refused, got ' + r.status);
    assert.strictEqual(r.json.error, 'Passkey rejected', 'no detail leaks');
  }
  // an assertion for one challenge cannot be used with another challenge
  const o1 = (await api('POST', '/admin/api/passkey/login/options', {})).json;
  const o2 = (await api('POST', '/admin/api/passkey/login/options', {})).json;
  const a1 = es.login(o1.challenge);
  assert.notStrictEqual(o1.challenge, o2.challenge);
  const swapped = JSON.parse(JSON.stringify(a1));
  const cd = JSON.parse(Buffer.from(swapped.response.clientDataJSON, 'base64url').toString()); cd.challenge = o2.challenge;
  swapped.response.clientDataJSON = b64u(JSON.stringify(cd));
  assert.strictEqual((await api('POST', '/admin/api/passkey/login/verify', swapped)).status, 401, 'tampered clientData breaks the signature');
  // challenges expire
  const realNow = Date.now;
  const old = (await api('POST', '/admin/api/passkey/login/options', {})).json;
  Date.now = () => realNow() + 6 * 60 * 1000;
  try { assert.strictEqual((await api('POST', '/admin/api/passkey/login/verify', es.login(old.challenge))).status, 401, 'expired challenge'); } finally { Date.now = realNow; }

  // ---- the login failure limiter (12 per minute here) shuts out a guesser ----
  let limited = false;
  for (let i = 0; i < 20; i++) { r = await api('POST', '/admin/api/passkey/login/verify', { id: 'x', response: {} }); if (r.status === 429) { limited = true; break; } }
  assert.ok(limited, 'passkey guessing is rate limited');
  // ...and a locked-out IP cannot use the token either (shared failure budget)
  assert.strictEqual((await api('GET', '/admin/api/stats', undefined, { Authorization: 'Bearer nope' })).status, 429);
  limited = null;

  // ---- sessions: tampering, other tokens, expiry ----
  const key = wa.deriveKey(process.env.ADMIN_TOKEN, 'evolve-admin-session-v1');
  const now = Date.now();
  assert.ok(wa.verifySession(key, session, now));
  assert.ok(!wa.verifySession(key, session, now + 13 * 3600 * 1000), 'sessions last 12 hours');
  assert.ok(!wa.verifySession(wa.deriveKey('another-admin-token-0123456789', 'evolve-admin-session-v1'), session, now), 'changing ADMIN_TOKEN signs every session out');
  const [p0, p1, p2] = session.split('.');
  const forged = Buffer.from(JSON.stringify({ v: 1, iat: now, exp: now + 1e12, n: 'x' })).toString('base64url');
  for (const t of [p0 + '.' + forged + '.' + p2, p0 + '.' + p1 + '.' + p2.slice(0, -2) + 'AA', 's1..', 's1.x', '', 's1.' + 'A'.repeat(600), 'S1.' + p1 + '.' + p2]) assert.ok(!wa.verifySession(key, t, now), 'bad session refused');

  // ---- RS256 (Windows Hello style) and a second key, then deleting one ----
  await new Promise((res) => setTimeout(res, 10));
  // fresh IP budget: restart the limiter by waiting is slow, so use the in-process module directly for the RS256 check
  const rs = makeAuthenticator(-257);
  const req = { headers: { host: '127.0.0.1:' + port }, socket: {} };
  const ro = passkeys.registrationOptions(req, now);
  const rb = rs.register(ro.challenge);
  const added = await passkeys.finishRegistration(req, { name: 'Phone', response: rb.response }, now);
  assert.strictEqual(added.alg, 'RS256');
  const lo = passkeys.loginOptions(req, now);
  assert.strictEqual(lo.allowCredentials.length, 2);
  const out = await passkeys.finishLogin(req, rs.login(lo.challenge), now);
  assert.ok(wa.verifySession(key, out.session, now));
  assert.strictEqual(await passkeys.remove(added.id), true);
  assert.strictEqual(await passkeys.remove(added.id), false);
  assert.strictEqual(passkeys.count(), 1);
  // limit of 5 keys
  for (let i = 0; i < 4; i++) { const a = makeAuthenticator(-7); const o = passkeys.registrationOptions(req, now); await passkeys.finishRegistration(req, { name: 'k' + i, response: a.register(o.challenge).response }, now); }
  assert.throws(() => passkeys.registrationOptions(req, now), /Too many/);
  // only HTTPS is accepted for real sites
  assert.throws(() => passkeys.registrationOptions({ headers: { host: 'admin.example.com' }, socket: {} }, now), /https/);
  assert.throws(() => passkeys.registrationOptions({ headers: { host: 'evil.com/<x>' }, socket: {} }, now), /host/);


  // ---- permanence: pinned passkeys survive a restart; saving is real or it fails loudly ----
  const config = require('./src/config'); const fs = require('fs'); const os = require('os'); const path = require('path');
  passkeys.reset();
  const pa1 = makeAuthenticator(-7);
  const added1 = await passkeys.finishRegistration(req, { name: 'Mem', response: pa1.register(passkeys.registrationOptions(req, now).challenge).response }, now);
  assert.strictEqual(added1.durable, false, 'memory storage is not permanent');
  assert.strictEqual(passkeys.atRisk(), 1);
  const exported = passkeys.exportJson();
  passkeys.reset();                                   // "restart": memory is gone
  assert.strictEqual(passkeys.count(), 0);
  config.ADMIN_PASSKEYS = exported; await passkeys.init();
  assert.strictEqual(passkeys.count(), 1); assert.strictEqual(passkeys.atRisk(), 0);
  assert.strictEqual(passkeys.list()[0].pinned, true); assert.strictEqual(passkeys.list()[0].durable, true);
  const lo2 = passkeys.loginOptions(req, now);
  assert.ok(wa.verifySession(key, (await passkeys.finishLogin(req, pa1.login(lo2.challenge), now)).session, now), 'the pinned passkey still signs in after the restart');
  assert.strictEqual(await passkeys.remove(added1.id), 'pinned', 'pinned passkeys are removed in the Render setting, not the page');
  // broken or hostile ADMIN_PASSKEYS never crashes and never adds a key
  for (const bad of ['not json', '{}', '[{"id":"x"}]', JSON.stringify([{ id: b64u(crypto.randomBytes(32)), publicKey: 'AAAA' }]), JSON.stringify([{ id: '../..', publicKey: 'x' }])]) {
    passkeys.reset(); config.ADMIN_PASSKEYS = bad; await passkeys.init();
    assert.strictEqual(passkeys.count(), 0, 'ignored: ' + bad.slice(0, 20));
  }
  // file storage is permanent and survives a restart
  config.ADMIN_PASSKEYS = '';
  const file = path.join(os.tmpdir(), 'pk-test-' + process.pid + '.json'); config.PASSKEYS_FILE = file;
  passkeys.reset();
  const pa2 = makeAuthenticator(-7);
  const added2 = await passkeys.finishRegistration(req, { name: 'Disk', response: pa2.register(passkeys.registrationOptions(req, now).challenge).response }, now);
  assert.strictEqual(added2.durable, true); assert.ok(fs.existsSync(file));
  passkeys.reset(); assert.strictEqual(passkeys.count(), 0);
  await passkeys.init(); assert.strictEqual(passkeys.count(), 1, 'loaded back from the file after a restart');
  assert.ok(wa.verifySession(key, (await passkeys.finishLogin(req, pa2.login(passkeys.loginOptions(req, now).challenge), now)).session, now));
  fs.unlinkSync(file);
  // a save that fails is reported, and the passkey is NOT kept
  const blocker = path.join(os.tmpdir(), 'pk-blocker-' + process.pid); fs.writeFileSync(blocker, 'x'); // a file where a folder would have to be
  config.PASSKEYS_FILE = path.join(blocker, 'sub', 'passkeys.json'); passkeys.reset();
  const pa3 = makeAuthenticator(-7);
  await assert.rejects(() => passkeys.finishRegistration(req, { name: 'Lost', response: pa3.register(passkeys.registrationOptions(req, now).challenge).response }, now), /could not be saved/);
  assert.strictEqual(passkeys.count(), 0, 'a passkey that was not saved is not kept');
  config.PASSKEYS_FILE = ''; fs.unlinkSync(blocker);
  await new Promise((res) => server.close(res));
  console.log('passkey tests passed');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
