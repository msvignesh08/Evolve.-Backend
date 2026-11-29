'use strict';
// Fakes an Upstash Redis REST database and checks that gifts survive a "restart" through it.
process.env.LOG_LEVEL = 'silent';
const http = require('http');
const assert = require('assert');
const store = new Map();
const kv = http.createServer((req, res) => {
  assert.strictEqual(req.headers.authorization, 'Bearer kv-token');
  const key = decodeURIComponent(req.url.split('/')[2]);
  if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ result: store.has(key) ? store.get(key) : null })); }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => { store.set(key, body); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ result: 'OK' })); });
});
kv.listen(0, '127.0.0.1', async () => {
  process.env.GIFTS_KV_URL = 'http://127.0.0.1:' + kv.address().port + '/';
  process.env.GIFTS_KV_TOKEN = 'kv-token';
  const gifts = require('./src/gifts');
  await gifts.init();
  assert.strictEqual(gifts.stats().storage, 'upstash');
  const g = gifts.create({ fingerprint: '111122223333', title: 'Kept', payload: { unlocks: ['theme:sunset'] } });
  gifts.claim('111122223333', { giftId: g.id });
  await gifts.flush();
  assert.ok(store.get('evolve-gifts-v1').includes('Kept'));
  gifts.reset();
  await gifts.init();
  const back = gifts.list('111122223333', { includeClaimed: true });
  assert.strictEqual(back.length, 1); assert.ok(back[0].claimedAt);
  kv.close();
  console.log('kv gift tests passed');
});
