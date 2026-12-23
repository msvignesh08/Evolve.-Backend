'use strict';
/**
 * Load test: simulated phones create rooms, join, and poll with If-None-Match like the real app does.
 *   node loadtest.js            (defaults: 100 phones, 8 s, in-process server)
 *   TARGET=https://your.onrender.com CLIENTS=50 DURATION=15 node loadtest.js   (test a deployed server; use sparingly on free plans)
 */
const external = process.env.TARGET || '';
if (!external) {
  process.env.LOG_LEVEL = 'silent';
  process.env.TRUST_PROXY_HOPS = '0';
  process.env.CREATE_LIMIT_PER_MIN = '1000000';
  process.env.JOIN_LIMIT_PER_MIN = '1000000';
  process.env.RATE_LIMIT_PER_MIN = '10000000';
  process.env.MAX_ROOMS = '5000';
}
const http = require('http');
const https = require('https');
const CLIENTS = parseInt(process.env.CLIENTS || '100', 10);
const DURATION_MS = parseInt(process.env.DURATION || '8', 10) * 1000;
const PER_ROOM = 5;

async function main() {
  let base = external;
  let server = null;
  if (!external) {
    server = require('./server').server;
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = 'http://127.0.0.1:' + server.address().port;
  }
  const url = new URL(base);
  const lib = url.protocol === 'https:' ? https : http;
  const agent = new lib.Agent({ keepAlive: true, maxSockets: 200 });
  const lat = [];
  const status = {};
  let bytes = 0;

  const call = (method, path, headers, body) => new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const req = lib.request({ hostname: url.hostname, port: url.port, method, path, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), agent }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
        status[res.statusCode] = (status[res.statusCode] || 0) + 1;
        bytes += d.length;
        let j = null;
        try { j = JSON.parse(d); } catch (e) { /* 304 */ }
        resolve({ status: res.statusCode, json: j, etag: res.headers.etag });
      });
    });
    req.on('error', () => { status.error = (status.error || 0) + 1; resolve({ status: 0 }); });
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });

  // setup: rooms of PER_ROOM phones each
  const phones = [];
  let host = null;
  for (let i = 0; i < CLIENTS; i++) {
    let r;
    if (i % PER_ROOM === 0) {
      r = await call('POST', '/rooms', {}, { nickname: 'P' + i });
      host = r.json;
    } else {
      r = await call('POST', '/rooms/' + host.code + '/join', {}, { nickname: 'P' + i });
    }
    phones.push({ code: host.code, headers: { 'X-Member-Id': r.json.memberId, 'X-Token': r.json.token }, etag: null });
  }
  lat.length = 0; Object.keys(status).forEach((k) => delete status[k]); bytes = 0;

  const t0 = Date.now();
  let total = 0;
  await Promise.all(phones.map(async (p) => {
    while (Date.now() - t0 < DURATION_MS) {
      const h = Object.assign({}, p.headers);
      if (p.etag) h['If-None-Match'] = p.etag;
      const r = await call('GET', '/rooms/' + p.code, h);
      if (r.etag) p.etag = r.etag;
      total += 1;
    }
  }));
  const secs = (Date.now() - t0) / 1000;
  lat.sort((a, b) => a - b);
  const pct = (q) => lat[Math.min(lat.length - 1, Math.floor(q * lat.length))];
  const errors = (status.error || 0) + Object.keys(status).filter((s) => Number(s) >= 500).reduce((a, s) => a + status[s], 0);
  console.log('Load test: ' + CLIENTS + ' phones polling flat out for ' + secs.toFixed(1) + ' s');
  console.log('  requests      ' + total + '  (' + Math.round(total / secs) + ' req/s)');
  console.log('  latency ms    p50 ' + pct(0.5).toFixed(2) + '  p95 ' + pct(0.95).toFixed(2) + '  p99 ' + pct(0.99).toFixed(2) + '  max ' + lat[lat.length - 1].toFixed(2));
  console.log('  statuses      ' + JSON.stringify(status));
  console.log('  body bytes    ' + bytes + ' (ETag/304 keeps polls tiny)');
  console.log('  errors        ' + errors);
  if (errors > 0) process.exitCode = 1;
  if (!external && pct(0.95) > 250) { console.error('p95 too high'); process.exitCode = 1; }
  agent.destroy();
  if (server) server.close();
}
main().catch((e) => { console.error(e); process.exit(1); });
