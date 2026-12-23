'use strict';
/** Starts the real entry point as a child process: admin is off without a token, and SIGTERM shuts down cleanly. */
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');

const PORT = 4200;
const env = Object.assign({}, process.env, { PORT: String(PORT), LOG_LEVEL: 'silent', ADMIN_TOKEN: '' });
const child = spawn(process.execPath, ['server.js'], { env, stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (path) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path }, (res) => { let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, body: d })); }).on('error', reject);
});

(async () => {
  for (let i = 0; i < 40; i++) { try { await get('/health'); break; } catch (e) { await sleep(100); } }
  let r = await get('/health');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(JSON.parse(r.body).ok, true);
  r = await get('/admin');
  assert.strictEqual(r.status, 404, 'admin dashboard is off without ADMIN_TOKEN');
  r = await get('/admin/api/stats');
  assert.strictEqual(r.status, 404);

  const t0 = Date.now();
  const code = await new Promise((resolve) => { child.on('exit', (c) => resolve(c)); child.kill('SIGTERM'); });
  assert.strictEqual(code, 0, 'clean exit code on SIGTERM');
  assert.ok(Date.now() - t0 < 3000, 'fast graceful shutdown');
  console.log('Shutdown tests passed (admin off by default, SIGTERM exits 0 in ' + (Date.now() - t0) + ' ms)');
})().catch((e) => { console.error(e); child.kill(); process.exit(1); });
