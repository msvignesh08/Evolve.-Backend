'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const wa = require('./webauthn');
const logger = require('./logger');

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const sessionKey = () => wa.deriveKey(config.ADMIN_TOKEN, 'evolve-admin-session-v1');
const unlockKey = () => wa.deriveKey(config.ADMIN_TOKEN, 'evolve-admin-unlock-v1');
const UNLOCK_MS = 10 * 60 * 1000;
const RESET_MS = 10 * 60 * 1000;

const file = () => config.ADMIN_AUTH_FILE || (config.GIFTS_FILE ? path.join(path.dirname(config.GIFTS_FILE), 'admin-auth.json') : '');
let stored = null; // { salt, hash } of a password chosen on the page
let reset = null;  // { code, exp, tries }
try { const f = file(); if (f && fs.existsSync(f)) stored = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { stored = null; }

const scrypt = (pw, salt) => crypto.scryptSync(String(pw), salt, 32);

function passwordOk(pw) {
  if (typeof pw !== 'string' || !pw || pw.length > 200) return false;
  if (stored) return crypto.timingSafeEqual(scrypt(pw, Buffer.from(stored.salt, 'hex')), Buffer.from(stored.hash, 'hex'));
  return same(pw, config.ADMIN_PASSWORD || config.ADMIN_TOKEN);
}

/** Username and password. Both are always compared so a wrong username takes as long as a wrong password. */
function login(username, password, now) {
  const u = same(String(username || '').trim().toLowerCase(), config.ADMIN_USER.toLowerCase());
  const p = passwordOk(password);
  if (!(u && p)) return null;
  return { session: wa.makeSession(sessionKey(), now, { m: 'pw' }), expiresAt: new Date(now + wa.SESSION_TTL_MS).toISOString() };
}

function setPassword(pw) {
  if (typeof pw !== 'string' || pw.length < 8 || pw.length > 200) { const e = new Error('Use 8 to 200 characters'); e.status = 400; throw e; }
  const salt = crypto.randomBytes(16);
  stored = { salt: salt.toString('hex'), hash: scrypt(pw, salt).toString('hex') };
  const f = file();
  if (f) { try { fs.writeFileSync(f, JSON.stringify(stored), { mode: 0o600 }); } catch (e) { logger.warn('admin password not saved to disk'); return false; } }
  return Boolean(f);
}

const mailReady = () => Boolean(config.RESEND_API_KEY && config.ADMIN_EMAIL);

async function sendCode(now) {
  if (!mailReady()) return false;
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  reset = { code: sha(code).toString('hex'), exp: now + RESET_MS, tries: 0 };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + config.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.MAIL_FROM, to: [config.ADMIN_EMAIL], subject: 'Your Evolve Ops reset code', text: 'Your code is ' + code + '. It works for 10 minutes. If you did not ask for it, ignore this email.' })
    });
    if (!r.ok) { logger.warn('reset mail rejected', { status: r.status }); reset = null; return false; }
    return true;
  } catch (e) { reset = null; return false; }
}

function useCode(code, pw, now) {
  if (!reset || now > reset.exp || reset.tries >= 5) { reset = null; return false; }
  reset.tries += 1;
  if (!crypto.timingSafeEqual(sha(String(code || '').trim()), Buffer.from(reset.code, 'hex'))) return false;
  setPassword(pw);
  reset = null;
  return true;
}

/** Seconds-old passkey sign-in, or 0 for anything else (a password session never counts as a passkey check). */
function sessionIat(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer s1.')) return 0;
  try { const p = JSON.parse(Buffer.from(h.slice(7).split('.')[1], 'base64url').toString('utf8')); return p.m ? 0 : (p.iat || 0); } catch (e) { return 0; }
}
const isSession = (req) => String(req.headers.authorization || '').startsWith('Bearer s1.');

function makeUnlock(now) {
  const exp = String(now + UNLOCK_MS);
  return { token: 'g1.' + exp + '.' + crypto.createHmac('sha256', unlockKey()).update('g1.' + exp).digest('base64url'), expiresAt: now + UNLOCK_MS };
}
function unlockValid(req, now) {
  const t = String(req.headers['x-unlock'] || '');
  const p = t.split('.');
  if (p.length !== 3 || p[0] !== 'g1' || !(Number(p[1]) > now)) return false;
  const good = crypto.createHmac('sha256', unlockKey()).update('g1.' + p[1]).digest('base64url');
  return p[2].length === good.length && crypto.timingSafeEqual(Buffer.from(p[2]), Buffer.from(good));
}

module.exports = { login, passwordOk, setPassword, sendCode, useCode, mailReady, makeUnlock, unlockValid, sessionIat, isSession, user: () => config.ADMIN_USER };
