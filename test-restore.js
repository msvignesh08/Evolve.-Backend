'use strict';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.CREATE_LIMIT_PER_MIN = '100000';
process.env.JOIN_LIMIT_PER_MIN = '100000';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.BACKUP_SECRET = 'test-secret-for-restore-suite-0123456789';
const assert = require('assert');
const { server } = require('./server');
const rooms = require('./src/rooms');
const backup = require('./src/backup');

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, { body, auth } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) { headers['X-Member-Id'] = auth.memberId; headers['X-Token'] = auth.token; }
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = null;
    try { json = await res.json(); } catch (e) { /* empty */ }
    return { status: res.status, json };
  };

  let r = await call('POST', '/rooms', { body: { nickname: 'Host', topic: 'Maths', durationMin: 30 } });
  assert.strictEqual(r.status, 201);
  const host = { memberId: r.json.memberId, token: r.json.token };
  const code = r.json.code;
  assert.ok(typeof r.json.backup === 'string' && r.json.backup.length > 40, 'create returns a sealed backup');
  assert.ok(!r.json.backup.includes(host.token), 'token not visible in blob');
  r = await call('POST', '/rooms/' + code + '/join', { body: { nickname: 'Guest' } });
  const guest = { memberId: r.json.memberId, token: r.json.token };
  r = await call('POST', '/rooms/' + code + '/start', { auth: host });
  assert.strictEqual(r.status, 200);
  r = await call('POST', '/rooms/' + code + '/status', { auth: guest, body: { status: 'focusing', focusedMs: 120000 } });
  r = await call('GET', '/rooms/' + code, { auth: guest });
  assert.strictEqual(r.status, 200);
  const blob = r.json.backup;
  assert.ok(blob, 'poll returns backup');
  const before = r.json;

  // the sealed blob is not plain JSON and has no readable names/hashes
  const dec = Buffer.from(blob, 'base64url').toString('latin1');
  assert.ok(!dec.includes('Guest') && !dec.includes('tokenHash'));

  // Render restarts the server: memory is gone
  rooms._rooms.clear();
  r = await call('GET', '/rooms/' + code, { auth: guest });
  assert.strictEqual(r.status, 404);

  // wrong token cannot restore
  r = await call('POST', '/rooms/restore', { auth: { memberId: guest.memberId, token: 'nope' }, body: { backup: blob } });
  assert.strictEqual(r.status, 401);
  // tampered blob refused
  const raw = Buffer.from(blob, 'base64url'); raw[raw.length - 1] ^= 1;
  r = await call('POST', '/rooms/restore', { auth: guest, body: { backup: raw.toString('base64url') } });
  assert.strictEqual(r.status, 400);
  // garbage refused
  r = await call('POST', '/rooms/restore', { auth: guest, body: { backup: 'x'.repeat(100) } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/rooms/restore', { auth: guest, body: {} });
  assert.strictEqual(r.status, 400);

  // guest restores the room
  r = await call('POST', '/rooms/restore', { auth: guest, body: { backup: blob } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.restored, true);
  assert.strictEqual(r.json.code, code);
  assert.strictEqual(r.json.topic, 'Maths');
  assert.strictEqual(r.json.status, 'running');
  assert.strictEqual(r.json.endAt, before.endAt);
  assert.strictEqual(r.json.members.length, 2);
  assert.strictEqual(r.json.youAre, guest.memberId);
  const g = r.json.members.find((m) => m.id === guest.memberId);
  assert.strictEqual(g.focusedMs, 120000);

  // host (older token, never re-registered) works without restoring again
  r = await call('GET', '/rooms/' + code, { auth: host });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.hostId, host.memberId);
  // a second restore is harmless and does not replace the room
  r = await call('POST', '/rooms/restore', { auth: host, body: { backup: blob } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.restored, false);
  // a stranger cannot use the blob
  r = await call('POST', '/rooms/restore', { auth: { memberId: 'abc', token: 'def' }, body: { backup: blob } });
  assert.strictEqual(r.status, 401);

  // expired snapshots are refused
  rooms._rooms.clear();
  const stale = backup.seal({ v: 1, code: 'ABCDEF', hostId: 'h', topic: 'x', durationMin: 25, status: 'lobby', startAt: 0, endAt: 0, createdAt: 1, lastActive: 1, savedAt: 1,
    members: [{ id: 'h', tokenHash: require('./src/security').sha256Hex('tok'), nickname: 'H', status: 'lobby', focusedMs: 0, updatedAt: 0 }] });
  r = await call('POST', '/rooms/restore', { auth: { memberId: 'h', token: 'tok' }, body: { backup: stale } });
  assert.strictEqual(r.status, 410);

  // a blob from another secret is refused
  const sealedWithOther = (() => {
    const c = require('crypto');
    const k = c.scryptSync('other-secret-other-secret-123456', 'evolve-room-backup-v1', 32);
    const iv = c.randomBytes(12); const ci = c.createCipheriv('aes-256-gcm', k, iv);
    const enc = Buffer.concat([ci.update('{"v":1}'), ci.final()]);
    return Buffer.concat([Buffer.from([1]), iv, ci.getAuthTag(), enc, Buffer.alloc(20)]).toString('base64url');
  })();
  r = await call('POST', '/rooms/restore', { auth: guest, body: { backup: sealedWithOther } });
  assert.strictEqual(r.status, 400);

  server.close();
  console.log('restore tests passed');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
