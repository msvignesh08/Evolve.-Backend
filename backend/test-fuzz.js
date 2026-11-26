'use strict';
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.CREATE_LIMIT_PER_MIN = '1000000';
process.env.JOIN_LIMIT_PER_MIN = '1000000';
process.env.RATE_LIMIT_PER_MIN = '1000000';
const assert = require('assert');
const http = require('http');
const { server } = require('./server');

const agent = new http.Agent({ keepAlive: true, maxSockets: 40 });
let seed = 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const ascii = (n) => Array.from({ length: n }, () => String.fromCharCode(33 + Math.floor(rnd() * 90))).join('');

function send(port, method, path, headers, body) {
  return new Promise((resolve) => {
    let req;
    try {
      req = http.request({ host: '127.0.0.1', port, method, path, headers, agent, timeout: 5000 }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
    } catch (e) { return resolve(-1); }
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(0));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function randomValue(depth) {
  const k = Math.floor(rnd() * 9);
  if (depth > 3 || k < 4) return pick([null, true, false, 0, -1, 1e308, 1.5, 25, 'x', '', 'a'.repeat(300), '<b>', '\u202E', '0x1e', 'focusing', 'done']);
  if (k < 6) return Array.from({ length: Math.floor(rnd() * 4) }, () => randomValue(depth + 1));
  const o = {};
  for (let i = 0; i < Math.floor(rnd() * 5); i++) o[pick(['nickname', 'topic', 'durationMin', 'status', 'focusedMs', ascii(4), '__proto__', 'constructor'])] = randomValue(depth + 1);
  return o;
}

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const j = { 'Content-Type': 'application/json' };

  // a few real rooms so requests reach deeper code paths
  const live = [];
  for (let i = 0; i < 4; i++) {
    const code = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/rooms', headers: j }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve(JSON.parse(d)));
      });
      req.end(JSON.stringify({ nickname: 'F' + i }));
    });
    live.push(code);
  }

  const methods = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD'];
  const paths = () => {
    const l = pick(live);
    return pick([
      '/', '/health', '/rooms', '/rooms/', '/rooms//', '/rooms/' + l.code, '/rooms/' + l.code + '/' + pick(['join', 'start', 'status', 'leave', 'settings', 'preview', 'x', '']),
      '/r/' + l.code, '/r/' + ascii(6), '/static/icon.svg', '/static/' + ascii(8), '/admin', '/admin/api/stats', '/rooms/%', '/rooms/%00', '/%zz',
      '/rooms/' + 'A'.repeat(2000), '/?' + ascii(300), '//rooms', '/rooms/' + l.code + '/status?x=' + ascii(20)
    ]);
  };

  const N = 4000;
  const counts = {};
  let inflight = 0;
  const tasks = [];
  for (let i = 0; i < N; i++) {
    const l = pick(live);
    const headers = {};
    if (rnd() < 0.7) headers['Content-Type'] = 'application/json';
    if (rnd() < 0.5) { headers['X-Member-Id'] = rnd() < 0.5 ? l.memberId : ascii(12); headers['X-Token'] = rnd() < 0.5 ? l.token : ascii(48); }
    if (rnd() < 0.2) headers['If-None-Match'] = ascii(26);
    if (rnd() < 0.2) headers['X-Forwarded-For'] = ascii(30);
    let body;
    const kind = rnd();
    if (kind < 0.5) body = JSON.stringify(randomValue(0));
    else if (kind < 0.65) body = ascii(Math.floor(rnd() * 60));
    else if (kind < 0.7) body = 'x'.repeat(5000 + Math.floor(rnd() * 3000));
    const method = pick(methods);
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') body = undefined;
    tasks.push(() => send(port, method, paths(), headers, body).then((s) => { counts[s] = (counts[s] || 0) + 1; }));
  }
  await new Promise((resolve) => {
    let idx = 0;
    const pump = () => {
      while (inflight < 40 && idx < tasks.length) {
        inflight++;
        tasks[idx++]().then(() => { inflight--; if (idx >= tasks.length && inflight === 0) resolve(); else pump(); });
      }
    };
    pump();
  });

  const fives = Object.keys(counts).filter((s) => Number(s) >= 500);
  console.log('  status counts:', JSON.stringify(counts));
  assert.deepStrictEqual(fives, [], 'server errors (5xx) found: ' + fives.join(','));
  const health = await send(port, 'GET', '/health', {});
  assert.strictEqual(health, 200, 'server still healthy after fuzzing');
  console.log('Fuzz tests passed (' + N + ' hostile requests, no 5xx, server alive)');
  agent.destroy();
  server.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
