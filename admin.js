'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');
const metrics = require('./metrics');
const rooms = require('./rooms');
const gifts = require('./gifts');
const groups = require('./groups');
const { sha256Hex, safeEqualHex } = require('./security');
const passkeys = require('./passkeys');

// One console for everything: overview, rooms and gifts. The gift catalogue is baked into the page so the form can list items.
const PAGE = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf8').replace('__CATALOG__', JSON.stringify(gifts.CATALOG).replace(/</g, '\\u003c'));

/** The dashboard is disabled unless a long ADMIN_TOKEN is set. */
const enabled = () => config.ADMIN_TOKEN.length >= 16;

function authorized(req) {
  const h = req.headers.authorization;
  if (typeof h !== 'string' || !h.startsWith('Bearer ')) return false;
  const given = h.slice(7);
  // A signed session from a passkey login, or the admin token itself. Digests are compared so length leaks nothing and timing is constant.
  if (given.startsWith('s1.')) return passkeys.sessionValid(given, Date.now());
  return safeEqualHex(sha256Hex(given), sha256Hex(config.ADMIN_TOKEN));
}

/** Aggregates only. No room codes, nicknames or tokens ever appear here. */
const history = []; // one point a minute, last 60 minutes
function sample() {
  const now = Date.now(), rl = rooms.adminList(now), gl = groups.adminList(now);
  rooms.sampleTrails(now);
  history.push({ t: now, people: rl.reduce((n, r) => n + r.members, 0), online: rl.reduce((n, r) => n + r.online, 0) + gl.reduce((n, g) => n + g.online, 0), rooms: rl.length, groups: gl.length });
  if (history.length > 60) history.shift();
}
setInterval(sample, 60000).unref();

function payload() {
  const g = gifts.stats();
  const snap = metrics.snapshot({
    version: config.VERSION,
    instance: { id: config.INSTANCE_ID, count: config.INSTANCE_COUNT },
    rooms: rooms.stats()
  });
  // Booleans and counts only. Never a token, secret or address.
  snap.health = {
    giftStorage: g.storage,
    groupsActive: groups.stats().active,
    groupMembers: groups.stats().members,
    groupStorage: groups.stats().storage,
    giftsLoaded: g.loaded,
    giftsPending: g.pending,
    giftsClaimed: g.claimed,
    giftsExpired: g.expired,
    giftsSigned: gifts.signingEnabled(),
    backupSecretSet: config.BACKUP_SECRET.length >= 32,
    passkeys: passkeys.count(),
    passkeysAtRisk: passkeys.atRisk(),
    passkeyStorage: passkeys.storage()
  };
  const now = Date.now(), rl = rooms.adminList(now), gl = groups.adminList(now);
  snap.people = {
    roomsOnline: rl.reduce((n, r) => n + r.online, 0),
    groupsOnline: gl.reduce((n, g) => n + g.online, 0),
    biggestRoom: rl.reduce((m, r) => Math.max(m, r.members), 0),
    biggestGroup: gl.reduce((m, g) => Math.max(m, g.members), 0),
    groups: gl.length
  };
  if (!history.length) sample();
  snap.history = history.slice();
  return snap;
}

/** The settings the room server runs with, for the Rooms tab. Nothing secret. */
function limits() {
  return {
    maxRooms: config.MAX_ROOMS,
    maxMembers: config.MAX_MEMBERS,
    idleTtlMin: Math.round(config.ROOM_IDLE_TTL_MS / 60000),
    doneTtlMin: Math.round(config.DONE_ROOM_TTL_MS / 60000),
    startDelaySec: Math.round(config.START_DELAY_MS / 1000),
    ratePerMin: config.RATE_LIMIT_PER_MIN,
    createPerMin: config.CREATE_LIMIT_PER_MIN,
    joinPerMin: config.JOIN_LIMIT_PER_MIN,
    giftStorage: gifts.stats().storage,
    giftsTotal: gifts.stats().total
  };
}

module.exports = { PAGE, enabled, authorized, payload, limits };
