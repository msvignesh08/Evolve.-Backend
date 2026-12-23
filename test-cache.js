'use strict';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.CREATE_LIMIT_PER_MIN = '100000';
process.env.JOIN_LIMIT_PER_MIN = '100000';
const assert = require('assert');
const http = require('http');
const { server } = require('./server');

function raw(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const j = { 'Content-Type': 'application/json' };
  let r = await raw(port, 'POST', '/rooms', j, { nickname: 'Host' });
  const host = JSON.parse(r.body);
  const hAuth = Object.assign({}, j, { 'X-Member-Id': host.memberId, 'X-Token': host.token });

  // polling with ETag
  r = await raw(port, 'GET', '/rooms/' + host.code, hAuth);
  assert.strictEqual(r.status, 200);
  const etag = r.headers.etag;
  assert.ok(/^"[a-f0-9]{24}"$/.test(etag), 'strong ETag from SHA-256');
  assert.strictEqual(r.headers['cache-control'], 'private, no-cache');
  const fullBytes = Buffer.byteLength(r.body);

  await new Promise((x) => setTimeout(x, 30)); // serverNow moves on, ETag must not
  r = await raw(port, 'GET', '/rooms/' + host.code, Object.assign({ 'If-None-Match': etag }, hAuth));
  assert.strictEqual(r.status, 304);
  assert.strictEqual(r.body, '');
  assert.strictEqual(r.headers.etag, etag);
  console.log('  poll: ' + fullBytes + ' bytes -> 0 bytes body on 304');

  r = await raw(port, 'GET', '/rooms/' + host.code, Object.assign({ 'If-None-Match': '"nope"' }, hAuth));
  assert.strictEqual(r.status, 200);

  // a change invalidates the ETag
  r = await raw(port, 'POST', '/rooms/' + host.code + '/join', j, { nickname: 'Asha' });
  assert.strictEqual(r.status, 201);
  r = await raw(port, 'GET', '/rooms/' + host.code, Object.assign({ 'If-None-Match': etag }, hAuth));
  assert.strictEqual(r.status, 200);
  assert.notStrictEqual(r.headers.etag, etag);
  assert.strictEqual(JSON.parse(r.body).members.length, 2);

  // a 304 still requires valid credentials
  r = await raw(port, 'GET', '/rooms/' + host.code, { 'If-None-Match': r.headers.etag });
  assert.strictEqual(r.status, 401);

  // static assets are the only cacheable responses
  r = await raw(port, 'GET', '/static/icon.svg', {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['content-type'], 'image/svg+xml');
  assert.ok(r.headers['cache-control'].startsWith('public, max-age=86400'));
  const se = r.headers.etag;
  r = await raw(port, 'GET', '/static/icon.svg', { 'If-None-Match': se });
  assert.strictEqual(r.status, 304);
  r = await raw(port, 'GET', '/static/nothing.svg', {});
  assert.strictEqual(r.status, 404);

  // dynamic responses must never be cached by a CDN or browser
  for (const p of ['/health', '/rooms/' + host.code + '/preview', '/r/' + host.code]) {
    r = await raw(port, 'GET', p, {});
    assert.strictEqual(r.headers['cache-control'], 'no-store', p);
  }
  r = await raw(port, 'GET', '/r/' + host.code, {});
  assert.ok(r.body.includes('/static/icon.svg?v='), 'invite page uses the cacheable icon');
  assert.ok(r.headers['content-security-policy'].includes("img-src 'self'"));

  console.log('Cache tests passed');
  server.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
