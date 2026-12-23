'use strict';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.ADMIN_LIMIT_PER_MIN = '100000';
process.env.GIFT_LIMIT_PER_MIN = '100000';
process.env.ADMIN_TOKEN = 'test-admin-token-0123456789';
process.env.GIFTS_FILE = require('path').join(require('os').tmpdir(), 'evolve-gifts-test-' + process.pid + '.json');
const assert = require('assert');
const fs = require('fs');
const { server } = require('./server');
const gifts = require('./src/gifts');

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, { body, admin } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (admin) headers.Authorization = 'Bearer ' + (admin === true ? process.env.ADMIN_TOKEN : admin);
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch (e) { /* empty */ }
    return { status: res.status, json };
  };
  const FP = '123456789012';

  // admin auth and validation
  let r = await call('POST', '/admin/api/gifts', { body: { fingerprint: FP, title: 'x' } });
  assert.strictEqual(r.status, 401);
  r = await call('POST', '/admin/api/gifts', { admin: 'wrong-token-wrong-token', body: { fingerprint: FP, title: 'x' } });
  assert.strictEqual(r.status, 401);
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: '12345', title: 'x' } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: FP, title: '' } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: FP, title: 'x', category: 'bogus' } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: FP, title: 'x', expiresAt: '2001-01-01T00:00:00Z' } });
  assert.strictEqual(r.status, 400);

  // create: object payload, JSON-string payload, plain-string payload, dashed ID
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: '1234-5678-9012', title: 'Sunset theme', message: 'Enjoy', category: 'timer_skin', payload: { unlocks: ['theme:sunset'] } } });
  assert.strictEqual(r.status, 201); assert.strictEqual(r.json.gift.fingerprint, FP);
  const g1 = r.json.gift;
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: FP, title: 'Random dial', category: 'random_gift', payload: '{"random":{"kind":"dial"}}' } });
  assert.strictEqual(r.status, 201); assert.deepStrictEqual(r.json.gift.payload, { random: { kind: 'dial' } });
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: FP, title: 'Code', payload: 'CODE-42' } });
  assert.deepStrictEqual(r.json.gift.payload, { rewardCode: 'CODE-42' });
  r = await call('POST', '/admin/api/gifts', { admin: true, body: { fingerprint: '999999999999', title: 'Other phone' } });
  assert.strictEqual(r.status, 201);

  // phone side
  r = await call('GET', '/api/gifts/abc');
  assert.strictEqual(r.status, 400);
  r = await call('GET', '/api/gifts/' + FP);
  assert.strictEqual(r.status, 200); assert.strictEqual(r.json.count, 3);
  assert.ok(r.json.gifts.every((g) => g.fingerprint === FP), 'only this phone\'s gifts');
  assert.ok(r.json.gifts.some((g) => g.payload.unlocks && g.payload.unlocks[0] === 'theme:sunset'));
  r = await call('GET', '/api/gifts/000000000000');
  assert.strictEqual(r.json.count, 0);

  // claim one, then claim all; claimed gifts hide unless includeClaimed=1
  r = await call('POST', '/api/gifts/' + FP + '/claim', { body: { giftId: g1.id } });
  assert.strictEqual(r.json.claimedCount, 1); assert.ok(r.json.claimed[0].claimedAt);
  r = await call('POST', '/api/gifts/' + FP + '/claim', { body: { giftId: g1.id } });
  assert.strictEqual(r.json.claimedCount, 0, 'cannot claim twice');
  r = await call('GET', '/api/gifts/' + FP);
  assert.strictEqual(r.json.count, 2);
  r = await call('GET', '/api/gifts/' + FP + '?includeClaimed=1');
  assert.strictEqual(r.json.count, 3);
  r = await call('POST', '/api/gifts/999999999999/claim', { body: { giftId: g1.id } });
  assert.strictEqual(r.json.claimedCount, 0, 'cannot claim another phone\'s gift');
  r = await call('POST', '/api/gifts/' + FP + '/claim', { body: { claimAll: true } });
  assert.strictEqual(r.json.claimedCount, 2);

  // admin list, filter, delete
  r = await call('GET', '/admin/api/gifts?status=claimed&fingerprint=1234-5678-9012', { admin: true });
  assert.strictEqual(r.json.gifts.length, 3); assert.strictEqual(r.json.stats.storage, 'file');
  r = await call('GET', '/admin/api/gifts?status=pending', { admin: true });
  assert.strictEqual(r.json.gifts.length, 1);
  r = await call('DELETE', '/admin/api/gifts/' + r.json.gifts[0].id, { admin: true });
  assert.strictEqual(r.status, 200);
  r = await call('DELETE', '/admin/api/gifts/nope', { admin: true });
  assert.strictEqual(r.status, 404);

  // expiry: an unclaimed gift disappears after expiresAt, a claimed one stays
  const soon = gifts.create({ fingerprint: '555555555555', title: 'Short', expiresAt: new Date(Date.now() + 60000).toISOString() });
  assert.strictEqual(gifts.list('555555555555', { now: Date.now() }).length, 1);
  assert.strictEqual(gifts.list('555555555555', { now: Date.now() + 120000 }).length, 0);
  assert.strictEqual(gifts.claim('555555555555', { giftId: soon.id, now: Date.now() + 120000 }).length, 0, 'expired gifts cannot be claimed');

  // limits
  for (let i = 0; i < 50; i++) gifts.create({ fingerprint: '777777777777', title: 'g' + i });
  assert.throws(() => gifts.create({ fingerprint: '777777777777', title: 'one too many' }), /unclaimed/);

  // admin page
  let res = await fetch(base + '/admin/gifts');
  assert.strictEqual(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('diver-black') && html.includes('sunset') && !html.includes('__CATALOG__'));

  // persistence: flush to the file, wipe memory, reload
  await gifts.flush();
  assert.ok(fs.existsSync(process.env.GIFTS_FILE));
  const before = gifts.stats().total;
  gifts.reset();
  assert.strictEqual(gifts.stats().total, 0);
  await gifts.init();
  assert.strictEqual(gifts.stats().total, before, 'gifts survive a restart');
  r = await call('GET', '/api/gifts/' + FP + '?includeClaimed=1');
  assert.strictEqual(r.json.count, 3, 'claimed state survives too');

  // catalog matches the app
  assert.strictEqual(gifts.CATALOG.dials.length, 20);
  assert.strictEqual(gifts.CATALOG.themes.filter((t) => t.free).length, 3);
  assert.deepStrictEqual(gifts.CATALOG.themes.filter((t) => t.free).map((t) => t.id), ['ios', 'violet', 'teal']);
  assert.ok(gifts.CATALOG.themes.some((t) => t.id === 'clay') && gifts.CATALOG.themes.some((t) => t.id === 'paper'), 'light themes are in the catalog');

  fs.unlinkSync(process.env.GIFTS_FILE);
  server.close();
  console.log('gift tests passed');
}
main().catch((e) => { console.error(e); process.exit(1); });
