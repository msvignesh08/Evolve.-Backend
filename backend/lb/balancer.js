'use strict';
/**
 * Stateless load balancer for several FocusOS backend instances. Zero dependencies.
 *
 * Rooms live in the memory of ONE instance, so requests for a room must always reach that instance.
 * Instance i only creates room codes whose first letter is CODE_ALPHABET[i] (INSTANCE_ID / INSTANCE_COUNT on the backends),
 * so this balancer routes /rooms/:code/* and /r/:code by that letter. No shared database and no sticky cookies are needed.
 * Room creation and other requests go round-robin to healthy instances.
 *
 * TARGETS must list the backends in INSTANCE_ID order. Set TRUST_PROXY_HOPS on the backends to the number of proxies in front of them.
 *   TARGETS=http://10.0.0.1:3000,http://10.0.0.2:3000 PORT=8080 node lb/balancer.js
 */
const http = require('http');

const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PORT = parseInt(process.env.PORT || '8080', 10);
const HEALTH_MS = parseInt(process.env.HEALTH_MS || '2000', 10);
const targets = (process.env.TARGETS || '').split(',').map((s) => s.trim()).filter(Boolean).map((u) => {
  const url = new URL(u);
  return { url, healthy: true, fails: 0, served: 0 };
});
if (targets.length === 0) {
  console.error('Set TARGETS=http://host1:3000,http://host2:3000');
  process.exit(1);
}

let rr = 0;
const roomPath = /^\/(?:rooms|r)\/([A-Za-z0-9]{6})(?:[/?]|$)/;

function ownerOf(code) {
  const i = ALPHA.indexOf(code[0].toUpperCase());
  return i < 0 ? null : targets[i % targets.length];
}

function pickHealthy() {
  for (let k = 0; k < targets.length; k++) {
    const t = targets[rr++ % targets.length];
    if (t.healthy) return t;
  }
  return null;
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}

function proxy(req, res, target) {
  target.served += 1;
  const headers = Object.assign({}, req.headers);
  headers['x-forwarded-for'] = (req.headers['x-forwarded-for'] ? req.headers['x-forwarded-for'] + ', ' : '') + (req.socket.remoteAddress || '');
  const preq = http.request({
    hostname: target.url.hostname, port: target.url.port, path: req.url, method: req.method, headers, timeout: 20000
  }, (pres) => {
    res.writeHead(pres.statusCode, pres.headers);
    pres.pipe(res);
  });
  preq.on('timeout', () => preq.destroy(new Error('upstream timeout')));
  preq.on('error', () => {
    target.fails += 1;
    if (!res.headersSent) json(res, 502, { error: 'Upstream error' });
    else res.destroy();
  });
  req.pipe(preq);
}

const server = http.createServer((req, res) => {
  if (req.url === '/lb/status') {
    // Internal addresses are never shown to the public: only health and counts.
    return json(res, 200, { targets: targets.map((t, i) => ({ instance: i, letter: ALPHA[i], healthy: t.healthy, served: t.served })) });
  }
  const m = roomPath.exec(req.url || '');
  if (m) {
    const owner = ownerOf(m[1]);
    if (!owner) return json(res, 404, { error: 'Room not found' });
    if (!owner.healthy) return json(res, 503, { error: 'This room is on a server that is unavailable right now' });
    return proxy(req, res, owner);
  }
  const t = pickHealthy();
  if (!t) return json(res, 503, { error: 'No server available' });
  return proxy(req, res, t);
});

function check(t) {
  const req = http.get({ hostname: t.url.hostname, port: t.url.port, path: '/health', timeout: 1000 }, (r) => {
    r.resume();
    if (r.statusCode === 200) { t.fails = 0; t.healthy = true; } else if (++t.fails >= 2) t.healthy = false;
  });
  req.on('timeout', () => req.destroy());
  req.on('error', () => { if (++t.fails >= 2) t.healthy = false; });
}
const timer = setInterval(() => targets.forEach(check), HEALTH_MS);
timer.unref();

server.listen(PORT, '0.0.0.0', () => console.log('balancer on ' + PORT + ' -> ' + targets.map((t) => t.url.origin).join(', ')));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
