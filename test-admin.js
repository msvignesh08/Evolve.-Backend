'use strict';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.ADMIN_LIMIT_PER_MIN = '100000';
process.env.ADMIN_TOKEN = 'test-admin-token-0123456789';
const assert = require('assert');
const { server } = require('./server');

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, { body, admin } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (admin) headers.Authorization = 'Bearer ' + process.env.ADMIN_TOKEN;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch (e) { /* html or empty */ }
    return { status: res.status, json };
  };

  // the console page: one page with all three tabs and the gift catalogue baked in
  const page = await fetch(base + '/admin');
  const html = await page.text();
  assert.strictEqual(page.status, 200);
  assert.ok(html.includes('data-tab="rooms"') && html.includes('data-tab="gifts"'));
  assert.ok(!html.includes('__CATALOG__'));

  // auth
  assert.strictEqual((await call('GET', '/admin/api/rooms')).status, 401);

  // two rooms, one of them started and then finished
  const a = await call('POST', '/rooms', { body: { nickname: 'Asha', topic: 'Maths', durationMin: 25 } });
  const b = await call('POST', '/rooms', { body: { nickname: 'Ravi', topic: 'Physics', durationMin: 25 } });
  assert.strictEqual(a.status, 201);
  let r = await call('GET', '/admin/api/rooms', { admin: true });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.rooms.length, 2);
  assert.strictEqual(r.json.stats.active, 2);
  assert.ok(r.json.limits.maxRooms > 0);

  // privacy: no real codes, nicknames or tokens in the admin list
  const text = JSON.stringify(r.json);
  assert.ok(!text.includes(a.json.code) && !text.includes(b.json.code), 'join code leaked');
  assert.ok(!text.includes('Asha') && !text.includes('Ravi'), 'nickname leaked');
  assert.ok(r.json.rooms.every((x) => /^[A-Z2-9]{2}\*{4}$/.test(x.codeHint)));

  // close one room
  const ref = r.json.rooms.find((x) => x.topic === 'Physics').ref;
  assert.strictEqual((await call('DELETE', '/admin/api/rooms/' + ref)).status, 401);
  assert.strictEqual((await call('DELETE', '/admin/api/rooms/' + ref, { admin: true })).status, 200);
  assert.strictEqual((await call('DELETE', '/admin/api/rooms/' + ref, { admin: true })).status, 404);
  r = await call('GET', '/admin/api/rooms', { admin: true });
  assert.strictEqual(r.json.rooms.length, 1);
  assert.strictEqual((await call('GET', '/rooms/' + b.json.code)).status, 404, 'closed room is gone for phones');

  // close all finished rooms: none are finished yet
  r = await call('POST', '/admin/api/rooms/close-done', { admin: true, body: {} });
  assert.strictEqual(r.json.closed, 0);
  require('./src/rooms')._rooms.get(a.json.code).status = 'done';
  r = await call('POST', '/admin/api/rooms/close-done', { admin: true, body: {} });
  assert.strictEqual(r.json.closed, 1);

  // overview health block: flags and counts only, never a secret
  r = await call('GET', '/admin/api/stats', { admin: true });
  assert.strictEqual(r.status, 200);
  assert.ok(r.json.health && r.json.health.giftStorage === 'memory');
  assert.strictEqual(typeof r.json.health.backupSecretSet, 'boolean');
  assert.strictEqual(r.json.health.giftsSigned, false, 'no signing key in this test');
  assert.ok(!JSON.stringify(r.json.health).includes(process.env.ADMIN_TOKEN));

  // expired gifts: counted, and the Expired filter lists them
  const gifts = require('./src/gifts');
  gifts.reset();
  const soon = new Date(Date.now() + 60000).toISOString();
  const g1 = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: '1111-2222-3333', title: 'Soon expires', category: 'timer_skin', payload: { unlocks: ['theme:sunset'] }, expiresAt: soon } });
  assert.strictEqual(g1.status, 201);
  await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: '1111-2222-3333', title: 'No expiry', category: 'timer_skin', payload: {} } });
  const realNow = Date.now; Date.now = () => realNow() + 3600000; // one hour later
  try {
    r = await call('GET', '/admin/api/gifts?status=expired', { admin: true });
    assert.strictEqual(r.json.gifts.length, 1);
    assert.strictEqual(r.json.gifts[0].title, 'Soon expires');
    assert.strictEqual(r.json.stats.expired, 1);
    r = await call('GET', '/admin/api/gifts?status=pending', { admin: true });
    assert.strictEqual(r.json.gifts.length, 1);
  } finally { Date.now = realNow; }
  gifts.reset();

  // the page carries the new controls
  assert.ok(html.includes('id="pause"') && html.includes('id="out"') && html.includes('id="g_csv"') && html.includes('id="r_q"'));

  // wrong method
  assert.strictEqual((await call('PUT', '/admin/api/rooms', { admin: true, body: {} })).status, 405);

  await new Promise((res) => server.close(res));
  console.log('admin console tests passed');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
