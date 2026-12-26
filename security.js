'use strict';
const crypto = require('crypto');

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Constant-time comparison of two equal-length hex digests. */
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length % 2 !== 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch (e) {
    return false;
  }
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

/** Tokens are only kept as SHA-256 digests on the server, so a memory dump or log never exposes a usable token. */
function tokenMatches(storedHash, given) {
  if (typeof given !== 'string' || given.length === 0 || given.length > 200) return false;
  return safeEqualHex(storedHash, sha256Hex(given));
}

// Control characters, zero-width characters and bidirectional overrides (used to spoof text direction).
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_TEXT, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Real client address. Behind N trusted proxies each proxy appends the address it saw to X-Forwarded-For,
 * so the trustworthy entry is the Nth from the right. Entries further left can be forged by the client.
 */
function clientIp(req, trustedHops) {
  const direct = req.socket.remoteAddress || 'unknown';
  if (trustedHops <= 0) return direct;
  const header = req.headers['x-forwarded-for'];
  if (typeof header !== 'string' || header.length === 0) return direct;
  const parts = header.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length < trustedHops) return direct;
  return parts[parts.length - trustedHops];
}

const SALT = crypto.randomBytes(16).toString('hex'); // new salt on every start: hashed IPs can't be linked across restarts
const ipHash = (ip) => sha256Hex(SALT + ip).slice(0, 12);

class RateLimiter {
  constructor(limit, windowMs, maxKeys) {
    this.limit = limit;
    this.windowMs = windowMs || 60 * 1000;
    this.maxKeys = maxKeys || 20000;
    this.hits = new Map();
  }

  /** Returns {limited, retryAfterSec}. */
  hit(key, now) {
    now = now || Date.now();
    let h = this.hits.get(key);
    if (!h || now >= h.resetAt) {
      if (this.hits.size >= this.maxKeys) this.sweep(now);
      h = { count: 0, resetAt: now + this.windowMs };
      this.hits.set(key, h);
    }
    h.count += 1;
    return { limited: h.count > this.limit, retryAfterSec: Math.max(1, Math.ceil((h.resetAt - now) / 1000)) };
  }

  /** Is this key already over its limit? Does not count a hit. */
  isLimited(key, now) {
    now = now || Date.now();
    const h = this.hits.get(key);
    if (!h || now >= h.resetAt) return { limited: false, retryAfterSec: 1 };
    return { limited: h.count >= this.limit, retryAfterSec: Math.max(1, Math.ceil((h.resetAt - now) / 1000)) };
  }

  sweep(now) {
    now = now || Date.now();
    for (const [k, h] of this.hits) if (now >= h.resetAt) this.hits.delete(k);
    if (this.hits.size >= this.maxKeys) this.hits.clear(); // hard cap against memory exhaustion
  }
}

function securityHeaders(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const https = proto === 'https' || Boolean(req.socket.encrypted);
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), interest-cohort=()',
    'X-Permitted-Cross-Domain-Policies': 'none'
  };
  if (https) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return h;
}

module.exports = { sha256Hex, safeEqualHex, newToken, tokenMatches, cleanText, clientIp, ipHash, RateLimiter, securityHeaders };
