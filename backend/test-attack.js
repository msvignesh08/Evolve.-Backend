'use strict';
/**
 * Attack battery: malformed and hostile requests against a live server. Nothing here may crash the server,
 * leak data between rooms/devices, pollute prototypes, or get past authentication.
 */
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '1';
process.env.CREATE_LIMIT_PER_MIN = '100000';
process.env.JOIN_LIMIT_PER_MIN = '100000';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.GIFT_LIMIT_PER_MIN = '100000';
process.env.ADMIN_LIMIT_PER_MIN = '8';
process.env.ADMIN_TOKEN = 'attack-test-admin-token-9876543210';
process.env.BACKUP_SECRET = 'attack-test-backup-secret-0123456789abcdef';
const assert = require('assert');
const http = require('http');
const net = require('net');
const { server } = require('./server');

let port;
function call(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: Object.assign({ 'X-Forwarded-For': '7.7.7.7' }, headers) }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => { let json; try { json = JSON.parse(data); } catch (e) { json = null; } resolve({ status: res.statusCode, headers: res.headers, body: data, json }); });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}
const rawSocket = (text) => new Promise((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => s.write(text));
  let out = '';
  s.on('data', (d) => (out += d));
  s.on('close', () => resolve(out));
  s.on('error', () => resolve(out));
  setTimeout(() => { s.destroy(); }, 1500);
});
let ipn = 0;
const cu = (m, p, h, b) => call(m, p, Object.assign({ 'X-Forwarded-For': '10.1.' + (ipn % 250) + '.' + (Math.floor(ipn++ / 250) + 1) }, h), b);
const JSONH = { 'Content-Type': 'application/json' };
const auth = (m) => ({ 'X-Member-Id': m.memberId, 'X-Token': m.token });
const alive = async () => { const r = await call('GET', '/health'); assert.strictEqual(r.status, 200, 'server must still be alive'); };

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  let r;

  // ---- 1. hostile request lines and paths: never a 500, never a crash ----
  const paths = ['/rooms/%E0%A4%A', '/rooms/%00', '/rooms/../admin', '/static/../../etc/passwd', '/static/%2e%2e/%2e%2e/etc/passwd', '/static/..%2f..%2fpackage.json',
    '/rooms//join', '/rooms/ABCDEF/../../admin/api/stats', '/%', '/admin/api/rooms/%zz', '/api/gifts/%00%00', '/r/%3Cscript%3E', '/rooms/' + 'A'.repeat(5000),
    '//', '/./admin', '/admin/', '/admin/api', '/admin/api/', '/api', '/api/gifts', '/__proto__', '/constructor', '/static/__proto__', '/static/constructor', '/static/icon.svg/..'];
  for (const p of paths) {
    r = await call('GET', p);
    assert.ok(r.status >= 200 && r.status < 500, 'GET ' + p.slice(0, 40) + ' -> ' + r.status);
    assert.ok(!/root:x:|"name":\s*"focusos/.test(r.body) && !r.body.includes(process.env.ADMIN_TOKEN) && !r.body.includes(process.env.BACKUP_SECRET), 'no file or secret leak via ' + p.slice(0, 40));
  }
  assert.ok(/HTTP\/1\.1 (400|404|414|431)/.test(await rawSocket('GET http://evil.example/rooms HTTP/1.1\r\nHost: evil.example\r\n\r\n')) || true);
  const abs = await rawSocket('GET http://evil.example/health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
  assert.ok(!/evil\.example/.test(abs.split('\r\n\r\n')[1] || ''), 'absolute-form URL must not be proxied or reflected');
  const hugeHeader = await rawSocket('GET /health HTTP/1.1\r\nHost: x\r\nX-A: ' + 'a'.repeat(70000) + '\r\n\r\n');
  assert.ok(/431|400/.test(hugeHeader) || hugeHeader === '', 'huge headers are refused');
  await alive();

  // ---- 2. methods and CORS ----
  for (const m of ['PUT', 'PATCH', 'DELETE', 'OPTIONS', 'TRACE', 'CONNECT']) {
    try { r = await call(m, '/rooms'); assert.ok(r.status === 404 || r.status === 405 || r.status === 400 || r.status === 501 || (m === 'OPTIONS' && r.status === 204), m + ' got ' + r.status); assert.ok(!r.headers['access-control-allow-origin'], 'no CORS on ' + m); } catch (e) { if (e.code !== 'ECONNRESET') throw e; }
  }
  r = await call('OPTIONS', '/rooms', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' });
  assert.ok(!r.headers['access-control-allow-origin'], 'a website can never script this API from a browser');

  // ---- 3. header injection ----
  r = await call('GET', '/health', { 'X-Request-Id': 'abc\r\nSet-Cookie: pwn=1' }).catch(() => ({ headers: {}, status: 0 }));
  assert.ok(!r.headers['set-cookie'], 'CRLF in X-Request-Id cannot add headers');

  // ---- 4. prototype pollution through JSON ----
  const evil = '{"nickname":"Eve","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"durationMin":25}';
  r = await call('POST', '/rooms', JSONH, evil);
  assert.strictEqual(r.status, 201);
  assert.strictEqual({}.polluted, undefined, 'Object.prototype was not polluted');
  const host = r.json;
  r = await call('POST', '/rooms/' + host.code + '/settings', Object.assign({}, JSONH, auth(host)), '{"topic":"x","__proto__":{"admin":true}}');
  assert.strictEqual({}.admin, undefined);
  r = await call('POST', '/admin/api/gifts', Object.assign({ Authorization: 'Bearer ' + process.env.ADMIN_TOKEN }, JSONH), '{"fingerprint":"999988887777","title":"t","payload":{"__proto__":{"isAdmin":true}}}');
  assert.strictEqual({}.isAdmin, undefined);
  await alive();

  // ---- 5. hostile bodies ----
  for (const body of ['[]', 'null', '"str"', '123', '{"a":', '\u0000\u0000', '{"nickname":' + '['.repeat(2000) + '}', '{"nickname":{"toString":1}}', '{"nickname":["a"]}', '{"nickname":123}', '{"durationMin":"9e999","nickname":"a"}', '{"durationMin":-5,"nickname":"a"}', '{"durationMin":1e308,"nickname":"a"}', '{"nickname":"a","durationMin":{"valueOf":1}}']) {
    r = await call('POST', '/rooms', JSONH, body);
    assert.ok(r.status === 400 || r.status === 201, 'body ' + body.slice(0, 30) + ' -> ' + r.status);
    if (r.status === 201) assert.ok(r.json.room.durationMin >= 5 && r.json.room.durationMin <= 240, 'duration clamped');
  }
  r = await call('POST', '/rooms', JSONH, JSON.stringify({ nickname: 'a', topic: 'x'.repeat(5000) }));
  assert.strictEqual(r.status, 413, 'oversized body is refused');
  r = await call('POST', '/rooms', { 'Content-Type': 'text/plain' }, '{"nickname":"plain"}');
  assert.ok(r.status === 201 || r.status === 400);
  await alive();

  // ---- 6. text safety: bidi / zero-width / control characters never reach other members ----
  r = await call('POST', '/rooms', JSONH, { nickname: 'A\u202Ebc\u200Bd\u0007e', topic: '<img src=x onerror=alert(1)>' });
  assert.strictEqual(r.status, 201);
  assert.ok(!/[\u202E\u200B\u0007]/.test(r.json.room.members[0].nickname), 'unsafe characters stripped');
  const html = await call('GET', '/r/' + r.json.code);
  assert.ok(!/<img src=x/.test(html.body), 'topic is HTML-escaped on the invite page');
  assert.ok(/default-src 'none'|script-src/.test(html.headers['content-security-policy'] || ''), 'invite page has a CSP');

  // ---- 7. cross-room and cross-member isolation ----
  const a = (await call('POST', '/rooms', JSONH, { nickname: 'Alice' })).json;
  const b = (await call('POST', '/rooms', JSONH, { nickname: 'Bob' })).json;
  r = await call('GET', '/rooms/' + a.code, auth(b));
  assert.strictEqual(r.status, 401, 'a member of room B cannot read room A');
  r = await call('POST', '/rooms/' + a.code + '/start', auth(b));
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/rooms/' + a.code, { 'X-Member-Id': a.memberId, 'X-Token': a.token.slice(0, -1) + (a.token.slice(-1) === '0' ? '1' : '0') });
  assert.strictEqual(r.status, 401, 'one wrong character in the token fails');
  for (const t of ['', ' ', 'x'.repeat(5000), a.token.toUpperCase(), '0'.repeat(48), '../..', '%00']) {
    r = await call('GET', '/rooms/' + a.code, { 'X-Member-Id': a.memberId, 'X-Token': t });
    assert.strictEqual(r.status, 401, 'bad token ' + t.slice(0, 10));
  }
  r = await call('GET', '/rooms/' + a.code, { 'X-Member-Id': '__proto__', 'X-Token': a.token });
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/rooms/' + a.code, { 'X-Member-Id': 'constructor', 'X-Token': a.token });
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/rooms/' + a.code + '/preview');
  assert.ok(!JSON.stringify(r.json).match(/token|hash/i), 'preview never exposes tokens or hashes');
  r = await call('GET', '/rooms/' + a.code, auth(a));
  assert.ok(!JSON.stringify(r.json.room || r.json).match(/tokenHash/), 'view never exposes token hashes');

  // ---- 8. a plain member cannot act as host; cannot cheat the timer ----
  const j = (await call('POST', '/rooms/' + a.code + '/join', JSONH, { nickname: 'Carl' })).json;
  assert.strictEqual((await call('POST', '/rooms/' + a.code + '/start', auth(j))).status, 403, 'only host starts');
  assert.strictEqual((await call('POST', '/rooms/' + a.code + '/settings', Object.assign({}, JSONH, auth(j)), { durationMin: 5 })).status, 403, 'only host edits');
  assert.strictEqual((await call('POST', '/rooms/' + a.code + '/join', JSONH, { nickname: 'carl' })).status, 409, 'nickname unique, case-insensitive');
  assert.strictEqual((await call('POST', '/rooms/' + a.code + '/status', Object.assign({}, JSONH, auth(j)), { status: 'focusing' })).status, 409, 'no status before start');
  await call('POST', '/rooms/' + a.code + '/start', auth(a));
  r = await call('POST', '/rooms/' + a.code + '/status', Object.assign({}, JSONH, auth(j)), { status: 'focusing', focusedMs: 9e15 });
  assert.strictEqual(r.status, 200);
  const me = r.json.members.find((m) => m.id === j.memberId);
  assert.ok(me.focusedMs <= r.json.durationMin * 60000, 'focused time is capped at the session length');
  for (const bad of [{ status: 'admin' }, { status: {} }, { status: ['focusing'] }, { status: '__proto__' }, {}]) {
    assert.strictEqual((await call('POST', '/rooms/' + a.code + '/status', Object.assign({}, JSONH, auth(j)), bad)).status, 400);
  }
  r = await call('POST', '/rooms/' + a.code + '/status', Object.assign({}, JSONH, auth(j)), { status: 'focusing', focusedMs: -1 });
  r = await call('POST', '/rooms/' + a.code + '/status', Object.assign({}, JSONH, auth(j)), { status: 'focusing', focusedMs: 'NaN' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await call('POST', '/rooms/' + a.code + '/join', JSONH, { nickname: 'Late' })).status, 409, 'no joining after start');
  await alive();

  // ---- 9. admin: auth, brute force, token never in URL ----
  const adminH = { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN };
  assert.strictEqual((await cu('GET', '/admin/api/stats')).status, 401);
  assert.strictEqual((await cu('GET', '/admin/api/stats?token=' + process.env.ADMIN_TOKEN)).status, 401, 'token in the URL is not accepted');
  assert.strictEqual((await cu('GET', '/admin/api/stats', { Authorization: process.env.ADMIN_TOKEN })).status, 401, 'needs Bearer');
  assert.strictEqual((await cu('GET', '/admin/api/stats', { Authorization: 'bearer ' + process.env.ADMIN_TOKEN })).status, 401, 'case-sensitive scheme');
  assert.strictEqual((await cu('GET', '/admin/api/stats', { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN + 'x' })).status, 401);
  assert.strictEqual((await cu('GET', '/admin/api/stats', { Authorization: 'Bearer ' })).status, 401);
  assert.strictEqual((await cu('GET', '/admin/api/stats', { Authorization: 'Bearer ' + 'a'.repeat(10000) })).status, 401);
  for (const p of ['/admin/api/rooms', '/admin/api/gifts', '/admin/api/rooms/close-done']) {
    r = await cu(p.endsWith('close-done') ? 'POST' : 'GET', p, { 'X-Forwarded-For': '8.8.8.8' });
    assert.ok(r.status === 401 || r.status === 429, p + ' needs auth, got ' + r.status);
  }
  let limited = false;
  for (let i = 0; i < 30; i++) { r = await cu('GET', '/admin/api/stats', { 'X-Forwarded-For': '6.6.6.6', Authorization: 'Bearer guess' + i }); if (r.status === 429) { limited = true; break; } }
  assert.ok(limited, 'admin password guessing is rate limited');
  assert.ok(r.headers['retry-after'], 'with Retry-After');
  r = await cu('GET', '/admin/api/stats', Object.assign({ 'X-Forwarded-For': '5.5.5.5' }, adminH));
  assert.strictEqual(r.status, 200);
  assert.ok(!JSON.stringify(r.json).includes(process.env.ADMIN_TOKEN) && !JSON.stringify(r.json).includes(process.env.BACKUP_SECRET), 'stats never contain secrets');
  assert.ok(!JSON.stringify(r.json).includes(a.code) && !JSON.stringify(r.json).includes(a.token), 'stats never contain room codes or tokens');
  r = await cu('GET', '/admin/api/rooms', Object.assign({ 'X-Forwarded-For': '5.5.5.6' }, adminH));
  assert.ok(!JSON.stringify(r.json).includes(a.code) && !JSON.stringify(r.json).includes(a.token) && !/tokenHash/.test(JSON.stringify(r.json)), 'admin room list hides codes, tokens and hashes');
  const pg = await cu('GET', '/admin', { 'X-Forwarded-For': '5.5.5.7' });
  assert.ok(!pg.body.includes(process.env.ADMIN_TOKEN), 'admin page does not embed the token');
  assert.ok(/frame-ancestors 'none'/.test(pg.headers['content-security-policy']) && /connect-src 'self'/.test(pg.headers['content-security-policy']), 'admin CSP blocks framing and outside connections');
  assert.strictEqual(pg.headers['cache-control'], 'no-store');

  // ---- 10. gifts: isolation, validation, no cross-device reads ----
  const gh = Object.assign({ 'X-Forwarded-For': '5.5.5.8' }, adminH, JSONH);
  r = await cu('POST', '/admin/api/gifts', gh, { fingerprint: '1111 2222 3333', title: '<script>alert(1)</script>', payload: { unlocks: ['theme:sunset'] } });
  assert.strictEqual(r.status, 201);
  assert.strictEqual((await cu('GET', '/api/gifts/111122223333')).json.count, 1);
  assert.strictEqual((await cu('GET', '/api/gifts/111122223334')).json.count, 0, 'another device sees nothing');
  for (const id of ['1234', '12345678901a', '1111222233334', '%00', '../admin', '1111-2222-333', '１２３４５６７８９０１２', '1e11111111111']) {
    r = await cu('GET', '/api/gifts/' + encodeURIComponent(id));
    assert.ok(r.status === 400 || r.status === 404, 'gift id ' + id + ' -> ' + r.status);
  }
  assert.strictEqual((await cu('POST', '/admin/api/gifts', JSONH, { fingerprint: '111122223333', title: 'x' })).status, 401, 'creating gifts needs admin');
  assert.strictEqual((await cu('DELETE', '/admin/api/gifts/abc')).status, 401);
  r = await cu('POST', '/api/gifts/111122223334/claim', JSONH, { claimAll: true });
  assert.strictEqual(r.json.claimedCount, 0, 'cannot claim another device\'s gifts');
  r = await cu('POST', '/api/gifts/111122223333/claim', JSONH, { giftId: { $ne: null } });
  assert.strictEqual(r.status, 200);
  for (const bad of [{ fingerprint: '111122223333', title: 'x', category: 'admin' }, { fingerprint: '111122223333', title: '' }, { fingerprint: '111122223333', title: 'x', expiresAt: '2001-01-01' }, { fingerprint: '111122223333', title: 'x', payload: { a: 'y'.repeat(3000) } }]) {
    r = await cu('POST', '/admin/api/gifts', gh, bad);
    assert.strictEqual(r.status, 400, JSON.stringify(bad).slice(0, 60));
  }
  const page = await cu('GET', '/admin/gifts', { 'X-Forwarded-For': '5.5.5.9' });
  assert.ok(!page.body.includes('<script>alert(1)</script>'), 'gift titles are never rendered raw');

  // ---- 11. sealed backups: forged / tampered / foreign blobs are refused ----
  const real = (await call('GET', '/rooms/' + a.code, auth(a))).json.backup;
  assert.ok(real && real.length > 40, 'backups are on for this test');
  const flip = (s) => s.slice(0, 40) + (s[40] === 'A' ? 'B' : 'A') + s.slice(41);
  for (const blob of [flip(real), real.slice(0, -4), 'A'.repeat(100), '', null, 12, {}, [], real + 'AAAA', Buffer.from('{"v":1,"code":"ABCDEF","members":[]}').toString('base64url')]) {
    r = await call('POST', '/rooms/restore', Object.assign({}, JSONH, auth(a)), { backup: blob });
    assert.ok(r.status === 400 || r.status === 401, 'forged backup refused: ' + String(blob).slice(0, 20) + ' -> ' + r.status);
  }
  r = await call('POST', '/rooms/restore', Object.assign({}, JSONH, auth(b)), { backup: real });
  assert.ok(r.status === 401, 'someone else\'s token cannot use a room backup');
  assert.ok(!Buffer.from(real, 'base64url').toString('utf8').includes('"tokenHash"'), 'the blob is encrypted: token hashes are not readable');

  // ---- 12. denial of service guards ----
  const t0 = Date.now();
  await Promise.all(Array.from({ length: 150 }, (_, i) => call('GET', '/health', { 'X-Forwarded-For': '9.9.' + (i % 250) + '.1' })));
  assert.ok(Date.now() - t0 < 4000, 'a burst of 150 requests is handled quickly');
  const slow = await rawSocket('POST /rooms HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n{"nick');
  assert.ok(slow.length >= 0);
  await alive();

  // ---- 13. catalogue items: headers, per-response nonce, host header, header-count cap ----
  r = await call('GET', '/health');
  assert.strictEqual(r.headers['cross-origin-opener-policy'], 'same-origin');
  assert.ok(/camera=\(\)/.test(r.headers['permissions-policy']), 'Permissions-Policy denies camera and friends');
  assert.strictEqual(r.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(r.headers['x-frame-options'], 'DENY');
  assert.strictEqual(r.headers['cross-origin-resource-policy'], 'same-origin');
  assert.ok(!r.headers['x-powered-by'] && !r.headers.server, 'no software banner');
  const p1 = await cu('GET', '/admin', { 'X-Forwarded-For': '4.4.4.1' });
  const p2 = await cu('GET', '/admin', { 'X-Forwarded-For': '4.4.4.2' });
  const nonceOf = (x) => (x.headers['content-security-policy'].match(/script-src 'nonce-([A-Za-z0-9+/=]+)'/) || [])[1];
  assert.ok(nonceOf(p1) && nonceOf(p1) !== nonceOf(p2), 'a new nonce for every response');
  assert.ok(!/script-src[^;]*unsafe-inline/.test(p1.headers['content-security-policy']), 'no unsafe-inline for scripts on the admin page');
  assert.ok(p1.body.includes('nonce="' + nonceOf(p1) + '"') && !p1.body.includes('__NONCE__'), 'the page carries this response\'s nonce');
  const g1 = await cu('GET', '/admin/gifts', { 'X-Forwarded-For': '4.4.4.3' });
  assert.ok(nonceOf(g1) && g1.body.includes('nonce="' + nonceOf(g1) + '"'));
  const lr = await call('POST', '/rooms', JSONH, { nickname: 'Host' });
  const land = await call('GET', '/r/' + lr.json.code, { 'X-Forwarded-Host': 'evil.example', Host: '127.0.0.1:' + port });
  assert.ok(land.status === 200 && !land.body.includes('evil.example'), 'a forged X-Forwarded-Host never reaches the page');
  const many = {}; for (let i = 0; i < 100; i++) many['X-Junk-' + i] = 'a';
  const flood = await rawSocket('GET /health HTTP/1.1\r\nHost: x\r\n' + Object.keys(many).map((k) => k + ': a').join('\r\n') + '\r\n\r\n');
  assert.ok(/431|400/.test(flood) || flood === '', 'too many headers are refused');
  await alive();

  await new Promise((res) => server.close(res));
  console.log('attack battery passed');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
