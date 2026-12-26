'use strict';
/**
 * Sealed room backups. The server seals a room snapshot with AES-256-GCM and hands the opaque blob to the phones.
 * Phones cannot read or change it (GCM tag), and it carries the members' token hashes, which must never be exposed.
 * After Render restarts the server, a phone uploads the blob and the room comes back.
 * The key comes from BACKUP_SECRET, which Render keeps across restarts (unlike the disk).
 */
const crypto = require('crypto');
const config = require('./config');

const VERSION = 1;
let keyCache = null;

function key() {
  if (!config.BACKUP_SECRET) return null;
  if (!keyCache) keyCache = crypto.scryptSync(config.BACKUP_SECRET, 'evolve-room-backup-v1', 32);
  return keyCache;
}

function enabled() {
  return key() !== null;
}

/** snapshot (plain object) -> base64url string, or null when no secret is configured */
function seal(snapshot) {
  const k = key();
  if (!k) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv);
  const plain = Buffer.from(JSON.stringify(snapshot), 'utf8');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([VERSION]), iv, tag, enc]).toString('base64url');
}

/** base64url string -> snapshot, or null if it is not a valid blob made with this server's key */
function unseal(blob) {
  const k = key();
  if (!k || typeof blob !== 'string' || blob.length < 40 || blob.length > 20000) return null;
  try {
    const raw = Buffer.from(blob, 'base64url');
    if (raw.length < 30 || raw[0] !== VERSION) return null;
    const iv = raw.subarray(1, 13);
    const tag = raw.subarray(13, 29);
    const enc = raw.subarray(29);
    const d = crypto.createDecipheriv('aes-256-gcm', k, iv);
    d.setAuthTag(tag);
    const plain = Buffer.concat([d.update(enc), d.final()]);
    const obj = JSON.parse(plain.toString('utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch (e) {
    return null;
  }
}

module.exports = { seal, unseal, enabled };
