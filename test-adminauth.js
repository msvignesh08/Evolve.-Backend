'use strict';
/** Console login (username + password), password change, forgot-password without email, and the second check before gifts. */
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.ADMIN_LIMIT_PER_MIN = '100000';
process.env.ADMIN_TOKEN = 'auth-test-admin-token-123456';
process.env.ADMIN_USER = 'Vignesh';
process.env.ADMIN_PASSWORD = 'first-password-1';
const assert = require('assert');
const { server } = require('./server');

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, body, headers) => {
    const res = await fetch(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  let r = await call('POST', '/admin/api/login', { username: 'vignesh', password: 'nope' });
  assert.strictEqual(r.status, 401);
  r = await call('POST', '/admin/api/login', { username: 'someone', password: 'first-password-1' });
  assert.strictEqual(r.status, 401, 'wrong username');
  r = await call('POST', '/admin/api/login', { username: 'vignesh', password: 'first-password-1' });
  assert.strictEqual(r.status, 200);
  const S = { Authorization: 'Bearer ' + r.json.session };
  assert.ok(r.json.session.startsWith('s1.'));
  assert.strictEqual((await call('GET', '/admin/api/stats', undefined, S)).status, 200);
  const st = (await call('GET', '/admin/api/stats', undefined, S)).json;
  assert.ok(st.people && Array.isArray(st.history) && st.history.length >= 1);
  // gifts need the second check for a session, but not for the raw token
  r = await call('GET', '/admin/api/gifts', undefined, S);
  assert.strictEqual(r.status, 403);
  assert.strictEqual((await call('GET', '/admin/api/gifts', undefined, { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN })).status, 200);
  assert.strictEqual((await call('POST', '/admin/api/unlock', { password: 'wrong' }, S)).status, 401);
  assert.strictEqual((await call('POST', '/admin/api/unlock', { passkey: true }, S)).status, 401, 'a plain password session is not a fresh passkey login');
  r = await call('POST', '/admin/api/unlock', { password: 'first-password-1' }, S);
  assert.strictEqual(r.status, 200);
  const U = Object.assign({ 'X-Unlock': r.json.token }, S);
  assert.strictEqual((await call('GET', '/admin/api/gifts', undefined, U)).status, 200);
  assert.strictEqual((await call('GET', '/admin/api/gifts', undefined, Object.assign({ 'X-Unlock': 'g1.9999999999999.AAAA' }, S))).status, 403, 'forged unlock');
  // change password
  assert.strictEqual((await call('POST', '/admin/api/password', { password: 'short' }, S)).status, 400);
  assert.strictEqual((await call('POST', '/admin/api/password', { password: 'second-password-2' }, S)).status, 200);
  assert.strictEqual((await call('POST', '/admin/api/login', { username: 'vignesh', password: 'first-password-1' })).status, 401);
  assert.strictEqual((await call('POST', '/admin/api/login', { username: 'vignesh', password: 'second-password-2' })).status, 200);
  // forgot password with no email configured says so and a guessed code never works
  r = await call('POST', '/admin/api/forgot', {});
  assert.deepStrictEqual([r.status, r.json.emailConfigured, r.json.sent], [200, false, false]);
  assert.strictEqual((await call('POST', '/admin/api/reset', { code: '123456', password: 'third-password-3' })).status, 401);
  assert.strictEqual((await call('GET', '/admin/api/login')).status, 405);
  // per-room metrics: anonymous members, counters, trail
  r = await call('POST', '/rooms', { nickname: 'Zed', topic: 'Maths', durationMin: 25 });
  assert.strictEqual(r.status, 201);
  const list = await call('GET', '/admin/api/rooms', undefined, S);
  const ref = list.json.rooms[0].ref;
  const det = await call('GET', '/admin/api/rooms/' + ref, undefined, S);
  assert.strictEqual(det.status, 200);
  assert.strictEqual(det.json.members, 1);
  assert.strictEqual(det.json.people[0].label, 'Host');
  assert.ok(!JSON.stringify(det.json).includes('Zed'), 'no nicknames in the console');
  assert.ok(Array.isArray(det.json.trail) && typeof det.json.requestsPerMin === 'number');
  assert.strictEqual((await call('GET', '/admin/api/rooms/nope', undefined, S)).status, 404);
  server.close();
  console.log('admin auth tests passed');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
