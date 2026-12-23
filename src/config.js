'use strict';
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

module.exports = {
  PORT: int(process.env.PORT, 3000),
  LOG_LEVEL: (process.env.LOG_LEVEL || 'info').toLowerCase(),
  START_DELAY_MS: int(process.env.START_DELAY_MS, 5000), // countdown so every phone starts together
  ROOM_IDLE_TTL_MS: 6 * 60 * 60 * 1000,
  DONE_ROOM_TTL_MS: 30 * 60 * 1000,
  ONLINE_WINDOW_MS: 20 * 1000,
  MAX_ROOMS: int(process.env.MAX_ROOMS, 500),
  MAX_MEMBERS: 12,
  MAX_BODY: 4096,
  RATE_LIMIT_PER_MIN: int(process.env.RATE_LIMIT_PER_MIN, 300),
  CREATE_LIMIT_PER_MIN: int(process.env.CREATE_LIMIT_PER_MIN, 10),
  JOIN_LIMIT_PER_MIN: int(process.env.JOIN_LIMIT_PER_MIN, 30),
  ADMIN_LIMIT_PER_MIN: int(process.env.ADMIN_LIMIT_PER_MIN, 10),
  // Number of trusted reverse proxies in front of this server (Render's load balancer = 1). Use 0 when running directly.
  TRUST_PROXY_HOPS: int(process.env.TRUST_PROXY_HOPS, 1),
  // Horizontal scaling: instance i only creates room codes starting with CODE_ALPHABET[i], so a stateless balancer can route by code.
  INSTANCE_ID: int(process.env.INSTANCE_ID, 0),
  INSTANCE_COUNT: Math.max(1, int(process.env.INSTANCE_COUNT, 1)),
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || '',
  // Console login. Without ADMIN_PASSWORD the ADMIN_TOKEN works as the first password. A password set through the page is kept in ADMIN_AUTH_FILE.
  ADMIN_USER: (process.env.ADMIN_USER || 'admin').trim().slice(0, 40),
  ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',
  ADMIN_AUTH_FILE: process.env.ADMIN_AUTH_FILE || '',
  // "Forgot password" mails a one-time code through Resend (https://resend.com, free plan). Needs RESEND_API_KEY and ADMIN_EMAIL.
  ADMIN_EMAIL: (process.env.ADMIN_EMAIL || '').trim(),
  RESEND_API_KEY: process.env.RESEND_API_KEY || '',
  MAIL_FROM: process.env.MAIL_FROM || 'Evolve Ops <onboarding@resend.dev>',
  // Where passkeys are kept when GIFTS_KV_* is not set (defaults to passkeys.json next to GIFTS_FILE; memory only if neither is set).
  PASSKEYS_FILE: process.env.PASSKEYS_FILE || '',
  // Passkeys pinned in the environment (JSON from Security > Copy for Render). They are public keys, not secrets, and survive every restart and redeploy.
  ADMIN_PASSKEYS: process.env.ADMIN_PASSKEYS || '',
  // Secret for sealing room backups kept on the phones. Render's generateValue creates it once and keeps it across restarts.
  BACKUP_SECRET: process.env.BACKUP_SECRET || '',
  MAX_RESTORE_BODY: 24 * 1024,
  // Developer gifts (see src/gifts.js). Upstash REST database = survives restarts on the free plan; GIFTS_FILE = a file on a disk.
  GIFTS_KV_URL: (process.env.GIFTS_KV_URL || '').replace(/\/+$/, ''),
  GIFTS_KV_TOKEN: process.env.GIFTS_KV_TOKEN || '',
  GIFTS_FILE: process.env.GIFTS_FILE || '',
  // ECDSA P-256 private key (base64 PKCS8). Gifts are signed with it; the app only unlocks gifts that verify with the matching public key.
  GIFT_SIGNING_KEY: process.env.GIFT_SIGNING_KEY || '',
  MAX_GIFTS: int(process.env.MAX_GIFTS, 5000),
  GIFT_LIMIT_PER_MIN: int(process.env.GIFT_LIMIT_PER_MIN, 30),
  APP_PACKAGE: process.env.APP_PACKAGE || 'com.phantomstrange.evolveapp',
  APP_DOWNLOAD_URL: process.env.APP_DOWNLOAD_URL || '',
  PUBLIC_BASE_URL: (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  CODE_ALPHABET: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',
  VERSION: require('../package.json').version
};
