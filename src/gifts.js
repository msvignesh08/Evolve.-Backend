'use strict';
/**
 * Developer gifts for single phones. A gift is addressed to a phone's 12-digit gift ID (shown in the app under Settings > Gifts).
 * The phone fetches the gifts for its ID, claims them, and unlocks the themes / timer dials inside.
 *
 * Storage (Render's free plan has no disk and restarts often, so memory alone would lose gifts):
 *   1. GIFTS_KV_URL + GIFTS_KV_TOKEN  an Upstash Redis REST database (free tier). Survives restarts and redeploys.
 *   2. GIFTS_FILE                      a file on a Render Disk (paid plans) or on your own machine.
 *   3. neither                         memory only (gifts vanish on restart). Fine for testing.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const { HttpError } = require('./errors');
const { cleanText } = require('./security');

const CATEGORIES = new Set(['subscription', 'timer_skin', 'room_perk', 'feature_unlock', 'random_gift']);
const KV_KEY = 'evolve-gifts-v1';
const MAX_PENDING_PER_DEVICE = 50;
const MAX_PASSES_PER_GIFT = 20;
const CATALOG = require('./gift-catalog.json');
const PAGE = fs.readFileSync(path.join(__dirname, 'gifts.html'), 'utf8').replace('__CATALOG__', JSON.stringify(CATALOG).replace(/</g, '\\u003c'));

let gifts = []; // oldest first
let loaded = false;
let saveTimer = null;
let saving = Promise.resolve();

const backend = () => (config.GIFTS_KV_URL && config.GIFTS_KV_TOKEN ? 'upstash' : config.GIFTS_FILE ? 'file' : 'memory');

function normalizeFingerprint(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.replace(/[\s-]+/g, '').toUpperCase();
  // new IDs: 6 digits, 2 digits, 2 letters, 2 letters/digits. Old all-digit IDs keep working.
  return /^(\d{12}|\d{8}[A-Z]{2}[A-Z0-9]{2})$/.test(id) ? id : null;
}

const isExpired = (g, now) => Boolean(g.expiresAt) && Date.parse(g.expiresAt) <= now;

// ---------- persistence ----------
async function kv(method, urlPath, body) {
  const res = await fetch(config.GIFTS_KV_URL + urlPath, {
    method,
    headers: { Authorization: 'Bearer ' + config.GIFTS_KV_TOKEN },
    body,
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) throw new Error('KV HTTP ' + res.status);
  return res.json();
}

async function load() {
  try {
    let text = null;
    if (backend() === 'upstash') {
      const j = await kv('GET', '/get/' + KV_KEY);
      text = typeof j.result === 'string' ? j.result : null;
    } else if (backend() === 'file' && fs.existsSync(config.GIFTS_FILE)) {
      text = fs.readFileSync(config.GIFTS_FILE, 'utf8');
    }
    if (text) {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) gifts = parsed.filter((g) => g && typeof g.id === 'string' && normalizeFingerprint(g.fingerprint));
    }
    logger.info('gifts loaded', { count: gifts.length, storage: backend() });
  } catch (e) {
    logger.error('gifts load failed', { message: String(e && e.message), storage: backend() });
  }
  loaded = true;
}

async function persist() {
  const text = JSON.stringify(gifts);
  if (backend() === 'upstash') await kv('POST', '/set/' + KV_KEY, text);
  else if (backend() === 'file') {
    fs.mkdirSync(path.dirname(config.GIFTS_FILE), { recursive: true });
    const tmp = config.GIFTS_FILE + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, config.GIFTS_FILE);
  }
}

/** Saves soon (batches bursts of changes), one save at a time. */
function scheduleSave() {
  if (backend() === 'memory') return;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saving = saving.then(persist).catch((e) => logger.error('gifts save failed', { message: String(e && e.message) }));
  }, 400);
  saveTimer.unref();
}

/** Writes everything now (used on shutdown and by tests). */
async function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (backend() === 'memory') return;
  saving = saving.then(persist).catch((e) => logger.error('gifts save failed', { message: String(e && e.message) }));
  await saving;
}

// ---------- logic ----------
// ---------- signing ----------
// Without this anyone could run their own copy of this server and unlock every theme and dial. The app only honours a gift whose
// signature verifies with the public key built into it, and the signature covers the device ID, so a gift cannot be moved to another phone.
const signingKey = (() => {
  if (!config.GIFT_SIGNING_KEY) return null;
  try {
    return crypto.createPrivateKey({ key: Buffer.from(config.GIFT_SIGNING_KEY, 'base64'), format: 'der', type: 'pkcs8' });
  } catch (e) {
    logger.error('GIFT_SIGNING_KEY is invalid, gifts will be unsigned', { message: String(e && e.message) });
    return null;
  }
})();
const signingEnabled = () => signingKey !== null;

/** The exact bytes that are signed. The app builds the same string (GiftVerifier.message in Gifts.kt). */
const signingMessage = (g, payloadJson) => ['evolve-gift-v1', g.id, g.fingerprint, g.category, g.expiresAt || '', payloadJson].join('\n');

function publicView(g) {
  const payloadJson = JSON.stringify(g.payload);
  const view = { id: g.id, fingerprint: g.fingerprint, category: g.category, title: g.title, message: g.message, payload: g.payload, payloadJson, createdAt: g.createdAt, expiresAt: g.expiresAt, claimedAt: g.claimedAt, sender: g.sender, sig: null };
  if (signingKey) view.sig = crypto.sign('sha256', Buffer.from(signingMessage(g, payloadJson), 'utf8'), signingKey).toString('base64');
  return view;
}

function list(fingerprint, opts) {
  const now = (opts && opts.now) || Date.now();
  const includeClaimed = Boolean(opts && opts.includeClaimed);
  return gifts.filter((g) => g.fingerprint === fingerprint && !isExpired(g, now) && (includeClaimed || !g.claimedAt) ).map(publicView);
}

/** Claims one gift (giftId), every gift (claimAll) or, with neither, the oldest waiting one. Claimed gifts never expire. */
function claim(fingerprint, opts) {
  const now = (opts && opts.now) || Date.now();
  const nowIso = new Date(now).toISOString();
  const claimed = [];
  for (const g of gifts) {
    if (g.fingerprint !== fingerprint || g.claimedAt || isExpired(g, now)) continue;
    if (opts.claimAll || (opts.giftId && g.id === opts.giftId) || (!opts.giftId && claimed.length === 0)) {
      g.claimedAt = nowIso;
      claimed.push(publicView(g));
      if (!opts.claimAll) break;
    }
  }
  if (claimed.length) scheduleSave();
  return claimed;
}

function parsePayload(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  let p = raw;
  if (typeof raw === 'string') {
    try { p = JSON.parse(raw); } catch (e) { return { rewardCode: cleanText(raw, 200) }; }
  }
  if (p === null || typeof p !== 'object' || Array.isArray(p)) return { rewardCode: cleanText(String(raw), 200) };
  if (JSON.stringify(p).length > 2000) throw new HttpError(400, 'Payload is too large (max 2000 characters)');
  if (p.passes !== undefined) {
    // emergency passes: a whole number from 1 to MAX_PASSES_PER_GIFT, credited once when the phone claims the gift
    const n = Number(p.passes);
    if (!Number.isInteger(n) || n < 1 || n > MAX_PASSES_PER_GIFT) throw new HttpError(400, 'passes must be a whole number from 1 to ' + MAX_PASSES_PER_GIFT);
    p.passes = n;
  }
  return p;
}

function create(input, now) {
  now = now || Date.now();
  const fingerprint = normalizeFingerprint(input.fingerprint);
  if (!fingerprint) throw new HttpError(400, 'Gift ID must be 12 characters, like 123456-47-SA-K9');
  const category = typeof input.category === 'string' ? input.category : 'timer_skin';
  if (!CATEGORIES.has(category)) throw new HttpError(400, 'Unknown category');
  const title = cleanText(input.title, 80);
  if (!title) throw new HttpError(400, 'Give the gift a title');
  const pending = gifts.filter((g) => g.fingerprint === fingerprint && !g.claimedAt && !isExpired(g, now)).length;
  if (pending >= MAX_PENDING_PER_DEVICE) throw new HttpError(409, 'This device already has ' + MAX_PENDING_PER_DEVICE + ' unclaimed gifts');
  let expiresAt = null;
  if (input.expiresAt) {
    const t = Date.parse(String(input.expiresAt));
    if (!Number.isFinite(t) || t <= now) throw new HttpError(400, 'expiresAt must be a future date');
    expiresAt = new Date(t).toISOString();
  }
  const gift = {
    id: crypto.randomBytes(9).toString('base64url'),
    fingerprint, category, title,
    message: cleanText(input.message, 280),
    payload: parsePayload(input.payload),
    createdAt: new Date(now).toISOString(),
    expiresAt, claimedAt: null,
    sender: cleanText(input.sender, 48) || 'Developer'
  };
  gifts.push(gift);
  if (gifts.length > config.MAX_GIFTS) {
    // drop the oldest claimed gifts first, then the oldest overall
    const idx = gifts.findIndex((g) => g.claimedAt);
    gifts.splice(idx >= 0 ? idx : 0, 1);
  }
  scheduleSave();
  return publicView(gift);
}

function listAll(filter) {
  const f = filter || {};
  const now = Date.now();
  return gifts.filter((g) => {
    if (f.fingerprint && g.fingerprint !== f.fingerprint) return false;
    if (f.status === 'pending' && (g.claimedAt || isExpired(g, now))) return false;
    if (f.status === 'claimed' && !g.claimedAt) return false;
    if (f.status === 'expired' && (g.claimedAt || !isExpired(g, now))) return false;
    return true;
  }).slice(-200).reverse().map((g) => Object.assign(publicView(g), { expired: !g.claimedAt && isExpired(g, now) }));
}

function remove(id) {
  const i = gifts.findIndex((g) => g.id === id);
  if (i < 0) return false;
  gifts.splice(i, 1);
  scheduleSave();
  return true;
}

function stats() {
  const now = Date.now();
  return { total: gifts.length, pending: gifts.filter((g) => !g.claimedAt && !isExpired(g, now)).length, claimed: gifts.filter((g) => g.claimedAt).length, expired: gifts.filter((g) => !g.claimedAt && isExpired(g, now)).length, storage: backend(), loaded };
}

/** Test helper. */
function reset() { gifts = []; }

module.exports = { signingEnabled, signingMessage, init: load, flush, list, claim, create, listAll, remove, stats, normalizeFingerprint, reset, CATALOG, CATEGORIES, PAGE };
