'use strict';
/** Starts 3 backend instances and the balancer, then proves rooms stay consistent and failover works. */
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BASE = 4100;
const children = [];

function start(file, env) {
  const c = spawn(process.execPath, [file], { env: Object.assign({}, process.env, env), stdio: 'ignore' });
  children.push(c);
  return c;
}
function req(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) { /* html */ } resolve({ status: res.statusCode, json: j, text: d }); });
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const common = { LOG_LEVEL: 'silent', TRUST_PROXY_HOPS: '0', INSTANCE_COUNT: '3', CREATE_LIMIT_PER_MIN: '100000', JOIN_LIMIT_PER_MIN: '100000', RATE_LIMIT_PER_MIN: '100000' };
  const backends = [0, 1, 2].map((i) => start('server.js', Object.assign({}, common, { PORT: String(BASE + 1 + i), INSTANCE_ID: String(i) })));
  start('lb/balancer.js', { PORT: String(BASE), HEALTH_MS: '250', TARGETS: [1, 2, 3].map((i) => 'http://127.0.0.1:' + (BASE + i)).join(',') });

  for (let i = 0; i < 60; i++) {
    try { const s = await req(BASE, 'GET', '/lb/status'); if (s.json && s.json.targets.every((t) => t.healthy)) break; } catch (e) { /* not up yet */ }
    await sleep(150);
  }
  const j = { 'Content-Type': 'application/json' };
  let r = await req(BASE, 'GET', '/lb/status');
  assert.ok(r.json.targets.every((t) => t.healthy), 'all instances healthy');

  // creation is spread over instances and each code starts with its instance letter
  const rooms = [];
  for (let i = 0; i < 30; i++) {
    r = await req(BASE, 'POST', '/rooms', j, { nickname: 'H' + i });
    assert.strictEqual(r.status, 201, 'create ' + i);
    rooms.push({ code: r.json.code, host: { 'X-Member-Id': r.json.memberId, 'X-Token': r.json.token, 'Content-Type': 'application/json' } });
  }
  const per = { A: 0, B: 0, C: 0 };
  rooms.forEach((x) => { assert.ok('ABC'.includes(x.code[0]), 'code letter ' + x.code); per[x.code[0]] += 1; });
  assert.ok(per.A === 10 && per.B === 10 && per.C === 10, 'round-robin creation: ' + JSON.stringify(per));
  console.log('  rooms per instance:', JSON.stringify(per));

  // every follow-up request lands on the instance that owns the room
  for (const room of rooms) {
    r = await req(BASE, 'POST', '/rooms/' + room.code + '/join', j, { nickname: 'Guest' });
    assert.strictEqual(r.status, 201, 'join ' + room.code);
    r = await req(BASE, 'GET', '/rooms/' + room.code, room.host);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.members.length, 2);
    r = await req(BASE, 'GET', '/rooms/' + room.code + '/preview', {});
    assert.strictEqual(r.json.memberCount, 2);
    r = await req(BASE, 'GET', '/r/' + room.code.toLowerCase(), {});
    assert.strictEqual(r.status, 200);
    r = await req(BASE, 'POST', '/rooms/' + room.code + '/start', room.host);
    assert.strictEqual(r.status, 200);
  }

  // failover: stop instance 1 (letter B). Its rooms are gone; the others keep working; new rooms avoid it.
  backends[1].kill('SIGTERM');
  for (let i = 0; i < 40; i++) { r = await req(BASE, 'GET', '/lb/status'); if (!r.json.targets[1].healthy) break; await sleep(150); }
  assert.strictEqual(r.json.targets[1].healthy, false, 'dead instance detected');
  for (const room of rooms) {
    r = await req(BASE, 'GET', '/rooms/' + room.code, room.host);
    if (room.code[0] === 'B') assert.strictEqual(r.status, 503, 'rooms on the dead instance answer 503');
    else assert.strictEqual(r.status, 200, 'other rooms unaffected');
  }
  for (let i = 0; i < 12; i++) {
    r = await req(BASE, 'POST', '/rooms', j, { nickname: 'N' + i });
    assert.strictEqual(r.status, 201, 'creation continues during failover');
    assert.ok(r.json.code[0] !== 'B', 'new rooms avoid the dead instance');
  }
  console.log('Load balancer tests passed (routing by room code, failover)');
}

main().then(() => { children.forEach((c) => c.kill()); process.exit(0); })
  .catch((e) => { console.error(e); children.forEach((c) => c.kill()); process.exit(1); });
