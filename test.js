'use strict';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.CREATE_LIMIT_PER_MIN = '100000';
process.env.JOIN_LIMIT_PER_MIN = '100000';
process.env.RATE_LIMIT_PER_MIN = '100000';
const assert = require('assert');
const http = require('http');
const { server } = require('./server');

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, path, { body, auth } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) { headers['X-Member-Id'] = auth.memberId; headers['X-Token'] = auth.token; }
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
    let json = null;
    try { json = await res.json(); } catch (e) { /* 204 */ }
    return { status: res.status, json };
  };

  // health
  let r = await call('GET', '/health');
  assert.strictEqual(r.status, 200);

  // create room
  r = await call('POST', '/rooms', { body: { nickname: 'Vignesh', topic: 'Engineering Maths', durationMin: 25 } });
  assert.strictEqual(r.status, 201);
  const host = { memberId: r.json.memberId, token: r.json.token };
  const code = r.json.code;
  assert.match(code, /^[A-Z2-9]{6}$/);
  assert.strictEqual(r.json.room.members.length, 1);
  assert.ok(!JSON.stringify(r.json.room).includes(host.token), 'token must not leak in room view');

  // validation
  r = await call('POST', '/rooms', { body: { nickname: '' } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/rooms', { body: { nickname: 'x', durationMin: 1 } });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/rooms', { body: 'not json' });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/rooms', { body: { nickname: 'x'.repeat(5000) } });
  assert.strictEqual(r.status, 413);

  // join
  r = await call('POST', '/rooms/' + code.toLowerCase() + '/join', { body: { nickname: 'Asha' } });
  assert.strictEqual(r.status, 201);
  const guest = { memberId: r.json.memberId, token: r.json.token };
  r = await call('POST', '/rooms/' + code + '/join', { body: { nickname: 'asha' } });
  assert.strictEqual(r.status, 409, 'duplicate nickname');
  r = await call('POST', '/rooms/ZZZZZZ/join', { body: { nickname: 'Nope' } });
  assert.strictEqual(r.status, 404);

  // auth
  r = await call('GET', '/rooms/' + code);
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/rooms/' + code, { auth: { memberId: guest.memberId, token: 'wrong' } });
  assert.strictEqual(r.status, 401);
  r = await call('GET', '/rooms/' + code, { auth: guest });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.members.length, 2);
  assert.strictEqual(r.json.youAre, guest.memberId);

  // only host can change settings / start
  r = await call('POST', '/rooms/' + code + '/start', { auth: guest });
  assert.strictEqual(r.status, 403);
  r = await call('POST', '/rooms/' + code + '/settings', { auth: host, body: { durationMin: 45, topic: 'Physics' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.durationMin, 45);
  r = await call('POST', '/rooms/' + code + '/status', { auth: guest, body: { status: 'focusing', focusedMs: 0 } });
  assert.strictEqual(r.status, 409, 'status before start');

  // start
  r = await call('POST', '/rooms/' + code + '/start', { auth: host });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.status, 'running');
  assert.strictEqual(r.json.endAt - r.json.startAt, 45 * 60 * 1000);
  assert.ok(r.json.startAt > r.json.serverNow);
  r = await call('POST', '/rooms/' + code + '/start', { auth: host });
  assert.strictEqual(r.status, 409, 'double start');

  // late join blocked
  r = await call('POST', '/rooms/' + code + '/join', { body: { nickname: 'Late' } });
  assert.strictEqual(r.status, 409);

  // status updates, clamped to duration
  r = await call('POST', '/rooms/' + code + '/status', { auth: guest, body: { status: 'focusing', focusedMs: 600000 } });
  assert.strictEqual(r.status, 200);
  r = await call('POST', '/rooms/' + code + '/status', { auth: host, body: { status: 'paused', focusedMs: 99999999999 } });
  assert.strictEqual(r.status, 200);
  const me = r.json.members.find((m) => m.id === host.memberId);
  assert.strictEqual(me.focusedMs, 45 * 60 * 1000);
  assert.strictEqual(me.status, 'paused');
  assert.ok(me.updatedAt > 0, 'status updates carry updatedAt for live shared time');
  r = await call('POST', '/rooms/' + code + '/status', { auth: host, body: { status: 'hacker' } });
  assert.strictEqual(r.status, 400);

  // host leaves mid-session: host transfers, member marked left
  r = await call('POST', '/rooms/' + code + '/leave', { auth: host });
  assert.strictEqual(r.status, 200);
  r = await call('GET', '/rooms/' + code, { auth: guest });
  assert.strictEqual(r.json.hostId, guest.memberId);
  assert.strictEqual(r.json.members.find((m) => m.id === host.memberId).status, 'left');

  // lobby leave removes member and deletes empty room
  r = await call('POST', '/rooms', { body: { nickname: 'Solo' } });
  const solo = { memberId: r.json.memberId, token: r.json.token };
  const code2 = r.json.code;
  r = await call('POST', '/rooms/' + code2 + '/leave', { auth: solo });
  assert.strictEqual(r.status, 200);
  r = await call('GET', '/rooms/' + code2, { auth: solo });
  assert.strictEqual(r.status, 404);


  // ---- preview + invite page ----
  r = await call('POST', '/rooms', { body: { nickname: '<img src=x onerror=alert(1)>', topic: 'Maths <b>&</b> Physics', durationMin: 30 } });
  assert.strictEqual(r.status, 201);
  const inv = { memberId: r.json.memberId, token: r.json.token };
  const invCode = r.json.code;
  r = await call('POST', '/rooms/' + invCode + '/join', { body: { nickname: 'Asha' } });
  assert.strictEqual(r.status, 201);

  r = await call('GET', '/rooms/' + invCode + '/preview');
  assert.strictEqual(r.status, 200, 'preview needs no auth');
  assert.strictEqual(r.json.memberCount, 2);
  assert.ok(r.json.members.includes('Asha'));
  assert.ok(!JSON.stringify(r.json).includes('token'));

  const rawGet = (path, headers) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
  let raw = await rawGet('/r/' + invCode.toLowerCase(), { Host: 'focusos-test.onrender.com', 'X-Forwarded-Proto': 'https' });
  let html = raw.body;
  assert.strictEqual(raw.status, 200);
  assert.ok(raw.headers['content-type'].startsWith('text/html'));
  assert.ok(html.includes('Asha') && html.includes('Join in Evolve'));
  assert.ok(!html.includes('<img src=x'), 'nicknames must be escaped');
  assert.ok(html.includes('&lt;img src=x'), 'escaped nickname shown');
  assert.ok(!html.includes('<b>&</b>'), 'topic must be escaped');
  assert.ok(html.includes('intent://join?code=' + invCode), 'intent link present');
  assert.ok(html.includes('scheme=focusos;package=com.phantomstrange.evolveapp'), 'intent targets the app');
  assert.ok(html.includes(encodeURIComponent('https://focusos-test.onrender.com')), 'server address embedded');
  assert.ok(raw.headers['content-security-policy'].includes("default-src 'none'"));

  let page = await fetch(base + '/r/ZZZZZZ');
  html = await page.text();
  assert.strictEqual(page.status, 404);
  assert.ok(html.includes('Room not available'));
  page = await fetch(base + '/r/bad');
  assert.strictEqual(page.status, 404);

  // once started the page no longer offers Join
  r = await call('POST', '/rooms/' + invCode + '/start', { auth: inv });
  assert.strictEqual(r.status, 200);
  page = await fetch(base + '/r/' + invCode);
  html = await page.text();
  assert.ok(html.includes('already started') && !html.includes('Join in Evolve'));

  // unknown routes
  r = await call('GET', '/nope');
  assert.strictEqual(r.status, 404);

  console.log('All backend tests passed');
  server.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
