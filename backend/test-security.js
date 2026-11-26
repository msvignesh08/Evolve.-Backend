'use strict';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '1';
process.env.CREATE_LIMIT_PER_MIN = '5';
process.env.JOIN_LIMIT_PER_MIN = '100000';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.ADMIN_TOKEN = 'test-admin-token-1234567890';
process.env.ADMIN_LIMIT_PER_MIN = '6';
const assert = require('assert');
const http = require('http');
const { server } = require('./server');
const roomsModule = require('./src/rooms');
const { tokenMatches, sha256Hex, cleanText } = require('./src/security');

function raw(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: Object.assign({}, headers) }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (m, p, h, b) => raw(port, m, p, h, b);
  const xff = (last, first) => ({ 'X-Forwarded-For': (first ? first + ', ' : '') + last, 'Content-Type': 'application/json' });
  let r;

  // 1. security headers
  r = await call('GET', '/health', { 'X-Forwarded-Proto': 'https' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(r.headers['x-frame-options'], 'DENY');
  assert.strictEqual(r.headers['referrer-policy'], 'no-referrer');
  assert.ok(r.headers['strict-transport-security'], 'HSTS over https');
  assert.ok(!r.headers['access-control-allow-origin'], 'no open CORS');
  r = await call('GET', '/health', {});
  assert.ok(!r.headers['strict-transport-security'], 'no HSTS over plain http');

  // 2. request ids
  r = await call('GET', '/health', { 'X-Request-Id': 'my-request-12345' });
  assert.strictEqual(r.headers['x-request-id'], 'my-request-12345');
  r = await call('GET', '/health', { 'X-Request-Id': 'bad id with spaces <script>' });
  assert.ok(/^[a-f0-9]{16}$/.test(r.headers['x-request-id']), 'unsafe id replaced');

  // 3. rate limiting trusts only the proxy-added (last) address, so a forged first entry changes nothing
  let created = 0;
  for (let i = 0; i < 5; i++) {
    r = await call('POST', '/rooms', xff('9.9.9.9', 'forged-' + i), { nickname: 'U' + i });
    if (r.status === 201) created += 1;
  }
  assert.strictEqual(created, 5);
  r = await call('POST', '/rooms', xff('9.9.9.9', 'brand-new-forged'), { nickname: 'U6' });
  assert.strictEqual(r.status, 429, 'forged X-Forwarded-For must not bypass the limit');
  assert.ok(Number(r.headers['retry-after']) >= 1);
  r = await call('POST', '/rooms', xff('8.8.8.8'), { nickname: 'Other' });
  assert.strictEqual(r.status, 201, 'a different real client is not limited');
  const room = JSON.parse(r.body);

  // 4. admin dashboard
  r = await call('GET', '/admin', xff('7.7.7.7'));
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.includes('Ops dashboard') && r.headers['content-security-policy'].includes("connect-src 'self'"));
  r = await call('GET', '/admin/api/stats', xff('7.7.7.7'));
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/admin/api/stats', Object.assign(xff('7.7.7.7'), { Authorization: 'Bearer wrong' }));
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/admin/api/stats', Object.assign(xff('7.7.7.7'), { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN }));
  assert.strictEqual(r.status, 200);
  const stats = JSON.parse(r.body);
  assert.ok(stats.requests.total > 5 && Array.isArray(stats.requests.perMinute) && stats.requests.perMinute.length === 30);
  assert.ok(stats.rooms.active >= 1 && stats.latency.count > 0);
  assert.ok(!r.body.includes(room.code) && !r.body.includes('Other') && !r.body.includes(room.token), 'stats expose no room data');
  for (let i = 0; i < 6; i++) r = await call('GET', '/admin/api/stats', Object.assign(xff('7.7.7.7'), { Authorization: 'Bearer nope' }));
  assert.strictEqual(r.status, 429, 'admin brute force is rate limited');

  // 5. tokens are stored only as SHA-256 digests
  for (const rm of roomsModule._rooms.values()) {
    for (const m of rm.members.values()) {
      assert.strictEqual(m.token, undefined);
      assert.ok(/^[a-f0-9]{64}$/.test(m.tokenHash));
    }
  }
  const member = roomsModule._rooms.get(room.code).members.get(room.memberId);
  assert.strictEqual(member.tokenHash, sha256Hex(room.token));
  assert.ok(!JSON.stringify(Array.from(roomsModule._rooms.values()).map((x) => Array.from(x.members.values()))).includes(room.token));
  assert.strictEqual(tokenMatches(member.tokenHash, room.token), true);
  for (const bad of ['', 'x', 'x'.repeat(500), undefined, null, 12, {}, room.token + 'a', room.token.slice(1)]) {
    assert.strictEqual(tokenMatches(member.tokenHash, bad), false);
  }

  // 6. text sanitising (bidi override, zero width, control characters)
  assert.strictEqual(cleanText('ab\u202Ecd\u200Bef\u0007g', 20), 'abcdefg');
  assert.strictEqual(cleanText('  lots   of    space ', 20), 'lots of space');

  // 7. strict input types
  const auth = Object.assign(xff('8.8.8.8'), { 'X-Member-Id': room.memberId, 'X-Token': room.token });
  for (const bad of ['30', 30.5, 1e308, '0x1e', -1, true, null, [30], {}]) {
    r = await call('POST', '/rooms/' + room.code + '/settings', auth, { durationMin: bad });
    assert.strictEqual(r.status, 400, 'durationMin ' + JSON.stringify(bad) + ' must be rejected');
  }
  r = await call('POST', '/rooms/' + room.code + '/start', auth);
  assert.strictEqual(r.status, 200);
  r = await call('POST', '/rooms/' + room.code + '/status', auth, { status: { $ne: 1 } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/rooms/' + room.code + '/status', auth, { status: 'focusing', focusedMs: '999999' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(JSON.parse(r.body).members[0].focusedMs, 0, 'string focusedMs ignored');

  // 8. oversized header and hostile paths
  r = await call('GET', '/health', { 'X-Big': 'a'.repeat(30000) }).catch((e) => ({ status: 0, err: e.code }));
  assert.ok(r.status === 431 || r.status === 0, 'huge header refused');
  for (const p of ['/static/../server.js', '/static/%2e%2e/server.js', '/static/..%2fserver.js', '/static/icon.svg/../../server.js', '/rooms/%00', '/rooms/' + 'A'.repeat(5000)]) {
    r = await call('GET', p, xff('6.6.6.6'));
    assert.ok(r.status === 404 || r.status === 401 || r.status === 400, p.slice(0, 40) + ' -> ' + r.status);
    assert.ok(!r.body.includes("require('http')"), 'no source leak');
  }
  for (const m of ['PUT', 'DELETE', 'PATCH']) {
    r = await call(m, '/rooms', xff('6.6.6.6'));
    assert.ok(r.status === 405 || r.status === 404);
  }

  console.log('Security tests passed');
  server.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
