'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');
const metrics = require('./metrics');
const rooms = require('./rooms');
const { sha256Hex, safeEqualHex } = require('./security');

const PAGE = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8');

/** The dashboard is disabled unless a long ADMIN_TOKEN is set. */
const enabled = () => config.ADMIN_TOKEN.length >= 16;

function authorized(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return false;
  // Compare digests so length differences leak nothing and the comparison is constant-time.
  return safeEqualHex(sha256Hex(h.slice(7)), sha256Hex(config.ADMIN_TOKEN));
}

/** Aggregates only. No room codes, nicknames or tokens ever appear here. */
function payload() {
  return metrics.snapshot({
    version: config.VERSION,
    instance: { id: config.INSTANCE_ID, count: config.INSTANCE_COUNT },
    rooms: rooms.stats()
  });
}

module.exports = { PAGE, enabled, authorized, payload };
