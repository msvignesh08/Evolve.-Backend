'use strict';
// Email + password accounts in Neon. Passwords are hashed (scrypt); emails are encrypted (AES-256-GCM).
const crypto = require('crypto');
const { clientIp } = require('./security');
const scrypt = require('util').promisify(crypto.scrypt);

let pool, ready;
const tries = new Map();
setInterval(() => tries.clear(), 15 * 60 * 1000).unref();

function key() {
  const k = Buffer.from(process.env.EMAIL_KEY || '', 'hex');
  if (k.length !== 32 || !process.env.DATABASE_URL) throw new Error('accounts not configured');
  return k;
}
async function db() {
  if (!pool) { const { Pool } = require('pg'); pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3 }); pool.on('error', () => {}); }
  if (!ready) ready = pool.query(`CREATE TABLE IF NOT EXISTS accounts (email_index text PRIMARY KEY, email_enc text NOT NULL,
    pass_salt text NOT NULL, pass_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_login timestamptz;
    ALTER TABLE accounts ADD COLUMN IF NOT EXISTS data text`).catch((e) => { ready = null; throw e; });
  await ready;
  return pool;
}
const index = (email) => crypto.createHmac('sha256', key()).update(email).digest('hex');
function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
// Older rows are plain text and pass through; they are sealed on the next upload.
function unseal(data) {
  if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) return data;
  const raw = Buffer.from(data, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}
function reply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
const mac = (s) => crypto.createHmac('sha256', key()).update('token:' + s).digest('hex');
const sign = (id) => { const p = id + '.' + (Date.now() + 90 * 864e5); return p + '.' + mac(p); };
function who(req) {
  const [id, exp, sig] = String(req.headers.authorization || '').slice(7).split('.');
  if (!sig || Number(exp) < Date.now()) return null;
  return same(Buffer.from(sig), Buffer.from(mac(id + '.' + exp))) ? id : null;
}
const GOOGLE_ID = '844330670107-oi3dh1f2bke8qljkkslvpbthfehmtogg.apps.googleusercontent.com';
function readJson(req, max = 8000) {
  return new Promise((ok, no) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > max) { no(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { ok(JSON.parse(s)); } catch (e) { no(e); } });
    req.on('error', no);
  });
}
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(a, b);

/** Returns true when the request was an accounts request. */
async function handle(req, res, path, method) {
  if (!path.startsWith('/accounts/')) return false;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (method === 'OPTIONS') return res.writeHead(204).end(), true;
  try {
    if (path === '/accounts/sync') {
      const id = who(req);
      if (!id) return reply(res, 401, { error: 'Log in again.' }), true;
      const p = await db();
      if (method === 'GET') {
        const r = (await p.query('SELECT data FROM accounts WHERE email_index=$1', [id])).rows[0];
        return reply(res, r ? 200 : 401, { data: r && unseal(r.data) }), true;
      }
      const b = await readJson(req, 4e6);
      const r = await p.query('UPDATE accounts SET data=$2 WHERE email_index=$1', [id, b.data ? seal(String(b.data)) : '']);
      return reply(res, r.rowCount ? 200 : 401, { ok: !!r.rowCount }), true;
    }
    if (method === 'GET' && path === '/accounts/count') {
      const want = process.env.ADMIN_TOKEN || '';
      if (!want || !same(Buffer.from(req.headers.authorization || ''), Buffer.from('Bearer ' + want))) return reply(res, 401, { error: 'unauthorized' }), true;
      const r = await (await db()).query('SELECT count(*)::int AS n FROM accounts');
      return reply(res, 200, { accounts: r.rows[0].n }), true;
    }
    if (method !== 'POST' || !['/accounts/signup', '/accounts/login', '/accounts/google', '/accounts/delete', '/accounts/forgot', '/accounts/reset'].includes(path)) return reply(res, 404, { error: 'not found' }), true;
    const ip = String(clientIp(req));
    tries.set(ip, (tries.get(ip) || 0) + 1);
    if (tries.get(ip) > 20) return reply(res, 429, { error: 'Too many tries. Wait 15 minutes.' }), true;
    const b = await readJson(req);
    if (path === '/accounts/google') {
      const g = await (await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(b.idToken || '')))).json();
      if (g.aud !== GOOGLE_ID || String(g.email_verified) !== 'true') return reply(res, 401, { error: 'Google sign-in was not accepted.' }), true;
      const mail = g.email.toLowerCase();
      await (await db()).query("INSERT INTO accounts(email_index,email_enc,pass_salt,pass_hash,last_login) VALUES($1,$2,'','',now()) ON CONFLICT (email_index) DO UPDATE SET last_login=now()", [index(mail), seal(mail)]);
      return reply(res, 200, { token: sign(index(mail)) }), true;
    }
    if (path === '/accounts/reset') {
      const [id, exp, sig] = String(b.token || '').split('.');
      const pass = String(b.password || '');
      if (pass.length < 8 || pass.length > 100) return reply(res, 400, { error: 'Use a password of 8+ characters.' }), true;
      const p = await db();
      const row = (await p.query('SELECT pass_hash FROM accounts WHERE email_index=$1', [String(id)])).rows[0];
      // signed with the old hash, so a link works only once
      if (!row || !sig || Number(exp) < Date.now() || !same(Buffer.from(sig), Buffer.from(mac('reset.' + id + exp + row.pass_hash))))
        return reply(res, 400, { error: 'This link has expired. Ask for a new one.' }), true;
      const salt = crypto.randomBytes(16);
      const hash = await scrypt(pass, salt, 64);
      await p.query('UPDATE accounts SET pass_salt=$2, pass_hash=$3 WHERE email_index=$1', [id, salt.toString('hex'), hash.toString('hex')]);
      return reply(res, 200, { ok: true }), true;
    }
    if (path === '/accounts/forgot') {
      const to = String(b.email || '').trim().toLowerCase();
      const id = index(to);
      const row = (await (await db()).query('SELECT pass_hash FROM accounts WHERE email_index=$1', [id])).rows[0];
      if (row) {
        const exp = Date.now() + 30 * 60000;
        const link = process.env.RESET_PAGE_URL + '#' + id + '.' + exp + '.' + mac('reset.' + id + exp + row.pass_hash);
        const r = await fetch(process.env.MAIL_URL, { method: 'POST', body: JSON.stringify({ secret: process.env.MAIL_SECRET, to, link }) });
        if ((await r.text()) !== 'ok') throw new Error('mail was not sent');
      }
      return reply(res, 200, { ok: true }), true;
    }
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120 || password.length < 8 || password.length > 100)
      return reply(res, 400, { error: 'Enter a valid email and a password of 8+ characters.' }), true;
    const p = await db();
    if (path === '/accounts/signup') {
      const salt = crypto.randomBytes(16);
      const hash = await scrypt(password, salt, 64);
      const r = await p.query('INSERT INTO accounts(email_index,email_enc,pass_salt,pass_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [index(email), seal(email), salt.toString('hex'), hash.toString('hex')]);
      return reply(res, r.rowCount ? 200 : 409, r.rowCount ? { ok: true } : { error: 'That email already has an account.' }), true;
    }
    const row = (await p.query('SELECT pass_salt,pass_hash FROM accounts WHERE email_index=$1', [index(email)])).rows[0];
    const hash = await scrypt(password, row ? Buffer.from(row.pass_salt, 'hex') : Buffer.alloc(16), 64);
    const ok = !!row && same(hash, Buffer.from(row.pass_hash, 'hex'));
    if (ok) await p.query('UPDATE accounts SET last_login=now() WHERE email_index=$1', [index(email)]);
    if (ok && path === '/accounts/delete') await p.query('DELETE FROM accounts WHERE email_index=$1', [index(email)]);
    return reply(res, ok ? 200 : 401, ok ? { ok: true, token: sign(index(email)) } : { error: 'Wrong email or password.' }), true;
  } catch (e) {
    console.error('accounts:', e.message);
    return reply(res, 503, { error: 'Accounts are unavailable right now.' }), true;
  }
}
/** Accounts created, and how many of them have logged in (ever, and in the last 24 hours). Null if unavailable. */
async function count() {
  try {
    key();
    return (await (await db()).query(`SELECT count(*)::int AS total, count(last_login)::int AS "loggedIn",
      (count(*) FILTER (WHERE last_login > now() - interval '24 hours'))::int AS "today" FROM accounts`)).rows[0];
  } catch (e) {
    return null;
  }
}

module.exports = { handle, count };
