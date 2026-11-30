'use strict';
/** Gifts are signed (ECDSA P-256) so an app can tell a real gift from one made up by a copy of this server. */
process.env.LOG_LEVEL = 'silent';
process.env.TRUST_PROXY_HOPS = '0';
process.env.RATE_LIMIT_PER_MIN = '100000';
process.env.ADMIN_LIMIT_PER_MIN = '100000';
process.env.GIFT_LIMIT_PER_MIN = '100000';
process.env.ADMIN_TOKEN = 'signing-test-admin-token-123456';
const crypto = require('crypto');
// a throw-away key pair for the test only (not the production key)
const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
process.env.GIFT_SIGNING_KEY = kp.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const assert = require('assert');
const { execFileSync } = require('child_process');
const { server } = require('./server');
const gifts = require('./src/gifts');

const verify = (g, pub) => crypto.verify('sha256', Buffer.from(['evolve-gift-v1', g.id, g.fingerprint, g.category, g.expiresAt || '', g.payloadJson].join('\n'), 'utf8'), pub, Buffer.from(g.sig || '', 'base64'));

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = async (method, path, body, admin) => {
    const res = await fetch(base + path, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, admin ? { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  assert.ok(gifts.signingEnabled());
  let r = await api('POST', '/admin/api/gifts', { fingerprint: '555566667777', title: 'Sunset', category: 'timer_skin', payload: { unlocks: ['theme:sunset'] }, expiresAt: new Date(Date.now() + 86400000).toISOString() }, true);
  assert.strictEqual(r.status, 201);
  r = await api('GET', '/api/gifts/555566667777');
  const g = r.json.gifts[0];
  assert.ok(g.sig && g.payloadJson, 'every gift carries a signature and the exact signed payload text');
  assert.ok(verify(g, kp.publicKey), 'signature verifies with the public key');
  assert.deepStrictEqual(JSON.parse(g.payloadJson), g.payload);
  // any change to what is signed breaks it
  for (const t of [{ payloadJson: '{"unlockAll":true}' }, { fingerprint: '555566667778' }, { id: 'other' }, { category: 'subscription' }, { expiresAt: null }, { sig: Buffer.from('x').toString('base64') }, { sig: null }]) {
    assert.ok(!verify(Object.assign({}, g, t), kp.publicKey), 'tampered ' + Object.keys(t)[0] + ' is rejected');
  }
  assert.ok(!verify(g, crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey), 'another server key cannot produce a valid gift');
  // claimed gifts are signed too (a reinstalled app fetches them back)
  r = await api('POST', '/api/gifts/555566667777/claim', { claimAll: true });
  assert.strictEqual(r.json.claimedCount, 1);
  assert.ok(verify(r.json.claimed[0], kp.publicKey));
  r = await api('GET', '/api/gifts/555566667777?includeClaimed=1');
  assert.ok(verify(r.json.gifts[0], kp.publicKey));
  // admin health reports signing
  r = await api('GET', '/admin/api/stats', undefined, true);
  assert.strictEqual(r.json.health.giftsSigned, true);
  assert.ok(!JSON.stringify(r.json).includes(process.env.GIFT_SIGNING_KEY), 'the private key is never exposed');
  await new Promise((res) => server.close(res));

  // without a key: unsigned, and a broken key falls back to unsigned instead of crashing
  for (const key of ['', 'not-a-key']) {
    const out = execFileSync(process.execPath, ['-e', "process.env.LOG_LEVEL='silent';const g=require('./src/gifts');const c=g.create({fingerprint:'111122223333',title:'t'});console.log(JSON.stringify({s:g.signingEnabled(),sig:c.sig}))"], { env: Object.assign({}, process.env, { GIFT_SIGNING_KEY: key }), cwd: __dirname }).toString().trim();
    assert.deepStrictEqual(JSON.parse(out), { s: false, sig: null });
  }
  console.log('gift signing tests passed');
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
