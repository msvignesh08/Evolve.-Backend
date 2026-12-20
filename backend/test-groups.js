'use strict';
// Study groups: a leaderboard of personal study time, independent of rooms. Run with: node test-groups.js
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.CREATE_LIMIT_PER_MIN = '100000';
process.env.JOIN_LIMIT_PER_MIN = '100000';
process.env.ADMIN_LIMIT_PER_MIN = '100000';
process.env.ADMIN_TOKEN = 'test-admin-token-0123456789';
const assert = require('assert');
const http = require('http');
const { server } = require('./server');
const groups = require('./src/groups');

const DAY = 86400000;

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, { body, creds, admin, etag } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (creds) { headers['X-Member-Id'] = creds.memberId; headers['X-Token'] = creds.token; }
    if (admin) headers.Authorization = 'Bearer ' + process.env.ADMIN_TOKEN;
    if (etag) headers['If-None-Match'] = etag;
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch (e) { /* empty */ }
    return { status: res.status, json, etag: res.headers.get('etag') };
  };
  const dayOf = (offsetMin, daysAgo = 0) => Math.floor((Date.now() + offsetMin * 60000) / DAY) - daysAgo;

  // ---- create ----
  let r = await call('POST', '/groups', { body: {} });
  assert.strictEqual(r.status, 400, 'a nickname is required');
  r = await call('POST', '/groups', { body: { nickname: 'Asha', name: 'Board exam crew', tzOffsetMin: 330, olderMin: 600, days: [[dayOf(330), 90], [dayOf(330, 1), 45]], status: 'focusing' } });
  assert.strictEqual(r.status, 201);
  const asha = { code: r.json.code, memberId: r.json.memberId, token: r.json.token };
  assert.ok(/^[A-Z0-9]{6}$/.test(asha.code));
  assert.strictEqual(r.json.group.name, 'Board exam crew');
  assert.ok(!JSON.stringify(r.json).includes('tokenHash'), 'no token hashes leave the server');
  let me = r.json.group.members[0];
  assert.strictEqual(me.todayMs, 90 * 60000, 'today is the phone\'s own local day');
  assert.strictEqual(me.weekMs, 135 * 60000);
  assert.strictEqual(me.totalMs, (600 + 135) * 60000, 'all time = older minutes + every reported day');
  assert.strictEqual(me.isHost, true);
  assert.strictEqual(me.status, 'focusing');

  // ---- preview + invite page need no login ----
  r = await call('GET', '/groups/' + asha.code + '/preview');
  assert.deepStrictEqual(r.json, { code: asha.code, name: 'Board exam crew', memberCount: 1, members: ['Asha'] });
  let page = await fetch(base + '/g/' + asha.code);
  assert.strictEqual(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('Board exam crew') && html.includes(asha.code) && !html.includes('tokenHash'));
  assert.strictEqual((await fetch(base + '/g/ZZZZZZ')).status, 404);
  r = await call('GET', '/groups/ZZZZZZ/preview');
  assert.strictEqual(r.status, 404);

  // ---- join: names are unique, time zones are the member's own ----
  r = await call('POST', '/groups/' + asha.code + '/join', { body: { nickname: 'asha' } });
  assert.strictEqual(r.status, 409, 'nickname taken (case-insensitive)');
  r = await call('POST', '/groups/' + asha.code + '/join', { body: {} });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/groups/' + asha.code + '/join', { body: { nickname: 'Ben', tzOffsetMin: -300, days: [[dayOf(-300), 120]], olderMin: 0 } });
  assert.strictEqual(r.status, 201);
  const ben = { code: asha.code, memberId: r.json.memberId, token: r.json.token };
  const benView = r.json.group.members.find((m) => m.nickname === 'Ben');
  assert.strictEqual(benView.todayMs, 120 * 60000);
  assert.strictEqual(benView.isHost, false);

  // ---- auth ----
  r = await call('GET', '/groups/' + asha.code);
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/groups/' + asha.code, { creds: { memberId: asha.memberId, token: 'wrong' } });
  assert.strictEqual(r.status, 401);
  r = await call('POST', '/groups/' + asha.code + '/sync', { body: {}, creds: { memberId: 'nobody', token: asha.token } });
  assert.strictEqual(r.status, 401);

  // ---- sync REPLACES the days (never double counts), answers with the fresh board ----
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: asha, body: { tzOffsetMin: 330, olderMin: 600, days: [[dayOf(330), 100]], status: 'idle' } });
  assert.strictEqual(r.status, 200);
  me = r.json.members.find((m) => m.nickname === 'Asha');
  assert.strictEqual(me.todayMs, 100 * 60000);
  assert.strictEqual(me.weekMs, 100 * 60000, 'yesterday was dropped because the phone did not report it any more');
  assert.strictEqual(me.totalMs, 700 * 60000);
  assert.strictEqual(me.status, 'idle');
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: asha, body: { days: [[dayOf(330), 100]] } });
  assert.strictEqual(r.json.members.find((m) => m.nickname === 'Asha').totalMs, 700 * 60000, 'same report twice = same total');

  // ---- the week window, old and future days, absurd values ----
  const week = [];
  for (let i = 0; i < 10; i++) week.push([dayOf(330, i), 60]); // 10 days of an hour each
  week.push([dayOf(330, 200), 600]);   // far too old: ignored
  week.push([dayOf(330, -30), 600]);   // far in the future: ignored
  week.push([dayOf(330, 2) - 0, 99999]); // clamped to 20 h
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: asha, body: { days: week } });
  me = r.json.members.find((m) => m.nickname === 'Asha');
  // days 0..6 count for the week: day 2 was overwritten by the clamped 20 h entry (the larger value wins)
  assert.strictEqual(me.weekMs, (60 + 60 + 1200 + 60 + 60 + 60 + 60) * 60000);
  assert.strictEqual(me.totalMs, (600 + 60 * 9 + 1200) * 60000);
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: asha, body: { days: 'lots' } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: asha, body: { days: [[1, 2, 3]] } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: asha, body: { days: [[dayOf(330), -5], [dayOf(330), 'x']] } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.members.find((m) => m.nickname === 'Asha').todayMs, 0, 'negative and non-numeric minutes count as nothing');

  // ---- two phones in different time zones each get their own "today" ----
  await call('POST', '/groups/' + asha.code + '/sync', { creds: ben, body: { tzOffsetMin: -300, days: [[dayOf(-300), 30], [dayOf(-300, 1), 200]] } });
  r = await call('GET', '/groups/' + asha.code, { creds: ben });
  const b = r.json.members.find((m) => m.nickname === 'Ben');
  assert.strictEqual(b.todayMs, 30 * 60000);
  assert.strictEqual(b.weekMs, 230 * 60000);
  assert.strictEqual(r.json.youAre, ben.memberId);

  // ---- ETag: an unchanged board costs almost nothing ----
  r = await call('GET', '/groups/' + asha.code, { creds: ben });
  const etag = r.etag;
  assert.ok(etag);
  r = await call('GET', '/groups/' + asha.code, { creds: ben, etag });
  assert.strictEqual(r.status, 304);
  await call('POST', '/groups/' + asha.code + '/sync', { creds: ben, body: { days: [[dayOf(-300), 31], [dayOf(-300, 1), 200]] } });
  r = await call('GET', '/groups/' + asha.code, { creds: ben, etag });
  assert.strictEqual(r.status, 200, 'one more minute changes the board');

  // ---- rename: host only ----
  r = await call('POST', '/groups/' + asha.code + '/settings', { creds: ben, body: { name: 'Hijack' } });
  assert.strictEqual(r.status, 403);
  r = await call('POST', '/groups/' + asha.code + '/settings', { creds: asha, body: { name: 'Night owls' } });
  assert.strictEqual(r.json.name, 'Night owls');
  r = await call('POST', '/groups/' + asha.code + '/settings', { creds: asha, body: { name: '   ' } });
  assert.strictEqual(r.status, 400);

  // ---- nickname change ----
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: ben, body: { nickname: 'Asha' } });
  assert.strictEqual(r.status, 409);
  r = await call('POST', '/groups/' + asha.code + '/sync', { creds: ben, body: { nickname: 'Benny' } });
  assert.ok(r.json.members.some((m) => m.nickname === 'Benny'));

  // ---- the group is full at 30 ----
  for (let i = 0; i < 28; i++) {
    r = await call('POST', '/groups/' + asha.code + '/join', { body: { nickname: 'P' + i } });
    assert.strictEqual(r.status, 201, 'member ' + i);
  }
  r = await call('POST', '/groups/' + asha.code + '/join', { body: { nickname: 'Late' } });
  assert.strictEqual(r.status, 409);

  // ---- leaving: the host role passes on, the last one out closes the group ----
  r = await call('POST', '/groups/' + asha.code + '/leave', { creds: asha });
  assert.strictEqual(r.status, 200);
  r = await call('GET', '/groups/' + asha.code, { creds: ben });
  assert.ok(r.json.members.every((m) => m.nickname !== 'Asha'));
  assert.ok(r.json.members.filter((m) => m.isHost).length === 1);
  r = await call('GET', '/groups/' + asha.code, { creds: asha });
  assert.strictEqual(r.status, 401, 'someone who left is no longer a member');

  // ---- rooms are untouched and have nothing to do with groups ----
  r = await call('POST', '/rooms', { body: { nickname: 'Host', durationMin: 25 } });
  assert.strictEqual(r.status, 201);
  assert.ok(!('todayMs' in r.json.room.members[0]), 'rooms still run on their own');
  r = await call('GET', '/groups/' + r.json.code, { creds: { memberId: 'x', token: 'y' } });
  assert.strictEqual(r.status, 404, 'a room code is not a group code');

  // ---- admin ----
  r = await call('GET', '/admin/api/groups');
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/admin/api/groups', { admin: true });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.groups.length, 1);
  assert.ok(!JSON.stringify(r.json).includes(asha.code) && !JSON.stringify(r.json).includes('token'), 'no join codes or tokens in the admin list');
  assert.strictEqual(r.json.groups[0].name, 'Night owls');
  const ref = r.json.groups[0].ref;
  r = await call('DELETE', '/admin/api/groups/' + ref, { admin: true });
  assert.strictEqual(r.status, 200);
  r = await call('GET', '/groups/' + asha.code + '/preview');
  assert.strictEqual(r.status, 404);
  r = await call('GET', '/health');
  assert.strictEqual(r.json.groups, 0);
  assert.strictEqual(typeof r.json.version, 'string');

  await new Promise((resolve) => server.close(resolve));
  await persistenceThroughFakeUpstash();
  console.log('group tests passed');
  process.exit(0);
}

/** Groups must survive a server restart: fake an Upstash database and "restart" by forgetting the memory. */
async function persistenceThroughFakeUpstash() {
  const store = new Map();
  const kv = http.createServer((req, res) => {
    assert.strictEqual(req.headers.authorization, 'Bearer kv-token');
    const key = decodeURIComponent(req.url.split('/')[2]);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify({ result: store.has(key) ? store.get(key) : null }));
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { store.set(key, body); res.end(JSON.stringify({ result: 'OK' })); });
  });
  await new Promise((r) => kv.listen(0, '127.0.0.1', r));
  const config = require('./src/config');
  config.GIFTS_KV_URL = 'http://127.0.0.1:' + kv.address().port;
  config.GIFTS_KV_TOKEN = 'kv-token';
  groups.reset();
  await groups.init();
  assert.strictEqual(groups.stats().storage, 'upstash');
  const now = Date.now();
  const { group, member, token } = groups.create({ nickname: 'Kavya', name: 'Persisted', tzOffsetMin: 330, olderMin: 120, days: [[groups.localDay(now, 330), 45]] }, now);
  const second = groups.join(group, { nickname: 'Dev', tzOffsetMin: 330 }, now);
  const code = group.code;
  await groups.flush();
  assert.ok(store.get('evolve-group-v1:' + code).includes('Persisted'));
  assert.ok(!store.get('evolve-group-v1:' + code).includes(token), 'only the token hash is stored');
  assert.deepStrictEqual(JSON.parse(store.get('evolve-groups-index-v1')), [code]);

  groups.reset(); // the "restart"
  assert.strictEqual(groups.stats().active, 0);
  await groups.init();
  const back = groups.getGroup(code);
  assert.strictEqual(back.name, 'Persisted');
  assert.strictEqual(back.members.size, 2);
  const m = groups.authenticate(back, { 'x-member-id': member.id, 'x-token': token }, now);
  assert.strictEqual(groups.view(back, m.id, now).members.find((x) => x.nickname === 'Kavya').totalMs, 165 * 60000, 'study time came back');
  assert.throws(() => groups.authenticate(back, { 'x-member-id': second.member.id, 'x-token': token }, now), /Not a member/);

  // a write that changes nothing is skipped; leaving and emptying removes the group from the index
  const writes = store.size;
  groups.sync(back, m, { days: [[groups.localDay(now, 330), 45]] }, now);
  await groups.flush();
  assert.strictEqual(store.size, writes);
  groups.leave(back, groups.authenticate(back, { 'x-member-id': second.member.id, 'x-token': second.token }, now));
  groups.leave(back, m);
  await groups.flush();
  assert.deepStrictEqual(JSON.parse(store.get('evolve-groups-index-v1')), []);
  groups.reset();
  await groups.init();
  assert.strictEqual(groups.stats().active, 0, 'an emptied group does not come back');
  kv.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
