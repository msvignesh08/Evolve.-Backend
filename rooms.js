'use strict';
/** Room state and rules. Pure logic: no HTTP in here. State lives in memory only. */
const crypto = require('crypto');
const config = require('./config');
const { HttpError } = require('./errors');
const { sha256Hex, newToken, tokenMatches, cleanText } = require('./security');
const backup = require('./backup');

const rooms = new Map();
const MEMBER_STATUSES = new Set(['focusing', 'paused', 'left', 'done']);
const ALPHA = config.CODE_ALPHABET;

function newCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const buf = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) code += ALPHA[buf[i] % ALPHA.length]; // 256 % 32 === 0, so no modulo bias
    // With several instances, instance i only issues codes starting with ALPHA[i]; a stateless balancer can route by that letter.
    if (config.INSTANCE_COUNT > 1) code = ALPHA[config.INSTANCE_ID % ALPHA.length] + code.slice(1);
    if (!rooms.has(code)) return code;
  }
  return null;
}

function parseDuration(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 5 || value > 240) {
    throw new HttpError(400, 'durationMin must be a whole number from 5 to 240');
  }
  return value;
}

function addMember(room, nickname, now) {
  const token = newToken();
  const member = {
    id: crypto.randomBytes(6).toString('hex'),
    tokenHash: sha256Hex(token),
    nickname,
    status: 'lobby',
    focusedMs: 0,
    updatedAt: now,
    joinedAt: now,
    lastSeen: now
  };
  room.members.set(member.id, member);
  return { member, token };
}

function refreshRoom(room, now) {
  if (room.status === 'running' && now >= room.endAt) {
    room.status = 'done';
    for (const m of room.members.values()) {
      if (m.status === 'focusing' || m.status === 'paused') m.status = 'done';
    }
  }
}

function getRoom(code, now) {
  const room = rooms.get(String(code).toUpperCase());
  if (!room) throw new HttpError(404, 'Room not found');
  refreshRoom(room, now);
  return room;
}

/** Look a room up without failing (used by the public invite page). */
function peek(code, now) {
  const room = rooms.get(String(code).toUpperCase());
  if (room) refreshRoom(room, now);
  return room;
}

function authenticate(room, headers, now) {
  const id = headers['x-member-id'];
  const token = headers['x-token'];
  const member = typeof id === 'string' ? room.members.get(id) : undefined;
  if (!member || !tokenMatches(member.tokenHash, token)) throw new HttpError(401, 'Not a member of this room');
  member.lastSeen = now;
  room.hits = (room.hits || 0) + 1;
  return member;
}

function view(room, memberId, now) {
  return {
    code: room.code,
    topic: room.topic,
    durationMin: room.durationMin,
    status: room.status,
    startAt: room.startAt,
    endAt: room.endAt,
    serverNow: now,
    hostId: room.hostId,
    youAre: memberId,
    members: Array.from(room.members.values()).map((m) => ({
      id: m.id,
      nickname: m.nickname,
      status: m.status,
      focusedMs: m.focusedMs,
      updatedAt: m.updatedAt || 0,
      online: now - m.lastSeen < config.ONLINE_WINDOW_MS,
      isHost: m.id === room.hostId
    }))
  };
}

/** Strong validator for HTTP caching: changes whenever anything a client displays changes (serverNow excluded). */
function etagOf(v) {
  const copy = Object.assign({}, v, { serverNow: 0 });
  return '"' + sha256Hex(JSON.stringify(copy)).slice(0, 24) + '"';
}

function preview(room) {
  const host = room.members.get(room.hostId);
  const names = Array.from(room.members.values()).filter((m) => m.status !== 'left').map((m) => m.nickname);
  return {
    code: room.code,
    topic: room.topic,
    durationMin: room.durationMin,
    status: room.status,
    host: host ? host.nickname : '',
    members: names,
    memberCount: names.length
  };
}

function create(body, now) {
  if (rooms.size >= config.MAX_ROOMS) throw new HttpError(503, 'Server is full, try again later');
  const nickname = cleanText(body.nickname, 20);
  if (!nickname) throw new HttpError(400, 'nickname required');
  const durationMin = body.durationMin === undefined ? 25 : parseDuration(body.durationMin);
  const code = newCode();
  if (!code) throw new HttpError(503, 'Could not allocate a room code');
  const room = {
    code,
    hostId: '',
    topic: cleanText(body.topic, 60) || 'Group study',
    durationMin,
    status: 'lobby',
    startAt: 0,
    endAt: 0,
    createdAt: now,
    lastActive: now,
    hits: 0,
    peak: 1,
    trail: [],
    members: new Map()
  };
  const { member, token } = addMember(room, nickname, now);
  room.hostId = member.id;
  rooms.set(code, room);
  return { room, member, token };
}

function join(room, body, now) {
  const nickname = cleanText(body.nickname, 20);
  if (!nickname) throw new HttpError(400, 'nickname required');
  if (room.status !== 'lobby') throw new HttpError(409, 'Session already started');
  if (room.members.size >= config.MAX_MEMBERS) throw new HttpError(409, 'Room is full');
  for (const m of room.members.values()) {
    if (m.nickname.toLowerCase() === nickname.toLowerCase()) throw new HttpError(409, 'Nickname already taken in this room');
  }
  const { member, token } = addMember(room, nickname, now);
  room.lastActive = now;
  return { member, token };
}

function requireHost(room, member) {
  if (member.id !== room.hostId) throw new HttpError(403, 'Only the host can do this');
}

function settings(room, member, body) {
  requireHost(room, member);
  if (room.status !== 'lobby') throw new HttpError(409, 'Session already started');
  if (body.durationMin !== undefined) room.durationMin = parseDuration(body.durationMin);
  if (body.topic !== undefined) room.topic = cleanText(body.topic, 60) || room.topic;
}

function start(room, member, now) {
  requireHost(room, member);
  if (room.status !== 'lobby') throw new HttpError(409, 'Session already started');
  room.status = 'running';
  room.startAt = now + config.START_DELAY_MS;
  room.endAt = room.startAt + room.durationMin * 60 * 1000;
}

function setStatus(room, member, body, now) {
  if (typeof body.status !== 'string' || !MEMBER_STATUSES.has(body.status)) throw new HttpError(400, 'Invalid status');
  if (room.status === 'lobby') throw new HttpError(409, 'Session has not started');
  const focused = body.focusedMs;
  if (typeof focused === 'number' && Number.isFinite(focused) && focused >= 0) {
    member.focusedMs = Math.min(Math.floor(focused), room.durationMin * 60 * 1000);
  }
  member.status = body.status;
  member.updatedAt = now;
}

function leave(room, member) {
  if (room.status === 'lobby') {
    room.members.delete(member.id);
    if (room.members.size === 0) {
      rooms.delete(room.code);
      return;
    }
    if (room.hostId === member.id) room.hostId = room.members.keys().next().value;
    return;
  }
  member.status = 'left';
  if (room.hostId === member.id) {
    const next = Array.from(room.members.values()).find((m) => m.id !== member.id && m.status !== 'left');
    if (next) room.hostId = next.id;
  }
}

function cleanup(now) {
  let removed = 0;
  for (const [code, room] of rooms) {
    refreshRoom(room, now);
    const idle = now - room.lastActive;
    if (idle > config.ROOM_IDLE_TTL_MS || (room.status === 'done' && idle > config.DONE_ROOM_TTL_MS)) {
      rooms.delete(code);
      removed += 1;
    }
  }
  return removed;
}


/** Plain snapshot of a room, including token hashes. Only ever leaves the server sealed (see backup.js). */
function snapshot(room, now) {
  return {
    v: 1,
    code: room.code,
    hostId: room.hostId,
    topic: room.topic,
    durationMin: room.durationMin,
    status: room.status,
    startAt: room.startAt,
    endAt: room.endAt,
    createdAt: room.createdAt,
    lastActive: room.lastActive,
    savedAt: now,
    members: Array.from(room.members.values()).map((m) => ({
      id: m.id, tokenHash: m.tokenHash, nickname: m.nickname, status: m.status, focusedMs: m.focusedMs, updatedAt: m.updatedAt || 0
    }))
  };
}

function sealRoom(room, now) {
  return backup.seal(snapshot(room, now));
}

/**
 * Brings a room back after the server lost its memory. The caller proves membership with its own token.
 * If the room already exists (another member restored it first) nothing is replaced.
 */
function restore(blob, headers, now) {
  if (!backup.enabled()) throw new HttpError(501, 'Backups are not enabled on this server');
  const snap = backup.unseal(blob);
  if (!snap || snap.v !== 1 || typeof snap.code !== 'string' || !/^[A-Z0-9]{6}$/.test(snap.code) || !Array.isArray(snap.members)) {
    throw new HttpError(400, 'Invalid backup');
  }
  const existing = rooms.get(snap.code);
  if (existing) {
    refreshRoom(existing, now);
    const member = authenticate(existing, headers, now);
    return { room: existing, member, restored: false };
  }
  const id = headers['x-member-id'];
  const token = headers['x-token'];
  const entry = snap.members.find((m) => m.id === id);
  if (!entry || typeof entry.tokenHash !== 'string' || !tokenMatches(entry.tokenHash, token)) {
    throw new HttpError(401, 'Not a member of this room');
  }
  const lastActive = Number(snap.lastActive) || 0;
  const expired = now - lastActive > config.ROOM_IDLE_TTL_MS || (snap.status === 'done' && now - lastActive > config.DONE_ROOM_TTL_MS);
  if (expired) throw new HttpError(410, 'This room has expired');
  if (snap.members.length > config.MAX_MEMBERS) throw new HttpError(400, 'Invalid backup');
  if (rooms.size >= config.MAX_ROOMS) throw new HttpError(503, 'Server is full, try again later');
  const room = {
    code: snap.code,
    hostId: String(snap.hostId || ''),
    topic: cleanText(snap.topic, 60) || 'Group study',
    durationMin: parseDuration(snap.durationMin),
    status: ['lobby', 'running', 'done'].includes(snap.status) ? snap.status : 'lobby',
    startAt: Number(snap.startAt) || 0,
    endAt: Number(snap.endAt) || 0,
    createdAt: Number(snap.createdAt) || now,
    lastActive: now,
    members: new Map()
  };
  for (const m of snap.members) {
    if (typeof m.id !== 'string' || typeof m.tokenHash !== 'string') continue;
    room.members.set(m.id, {
      id: m.id,
      tokenHash: m.tokenHash,
      nickname: cleanText(m.nickname, 20) || 'Member',
      status: m.status === 'lobby' || MEMBER_STATUSES.has(m.status) ? m.status : 'lobby',
      focusedMs: Math.max(0, Number(m.focusedMs) || 0),
      updatedAt: Number(m.updatedAt) || 0,
      lastSeen: 0
    });
  }
  if (!room.members.has(room.hostId)) room.hostId = room.members.keys().next().value;
  rooms.set(room.code, room);
  refreshRoom(room, now);
  const member = authenticate(room, headers, now);
  return { room, member, restored: true };
}

/** Short opaque handle for a room, so the admin console can act on a room without the real join code ever leaving the server. */
const adminRef = (code) => sha256Hex('admin-ref:' + code).slice(0, 12);

/**
 * Rooms for the admin console. No join codes (only a masked hint), nicknames or tokens: just what is needed to see what is
 * happening and to close a room. Newest activity first.
 */
function adminList(now) {
  const out = [];
  for (const room of rooms.values()) {
    refreshRoom(room, now);
    let online = 0;
    for (const m of room.members.values()) if (now - m.lastSeen < config.ONLINE_WINDOW_MS) online += 1;
    out.push({
      ref: adminRef(room.code),
      codeHint: room.code.slice(0, 2) + '****',
      topic: room.topic,
      status: room.status,
      durationMin: room.durationMin,
      members: room.members.size,
      online,
      ageMin: Math.max(0, Math.round((now - room.createdAt) / 60000)),
      idleMin: Math.max(0, Math.round((now - room.lastActive) / 60000)),
      endsInSec: room.status === 'running' ? Math.max(0, Math.round((room.endAt - now) / 1000)) : null
    });
  }
  return out.sort((a, b) => a.idleMin - b.idleMin);
}

/** Called once a minute: remembers how many people were online in each room, for the per-room chart. */
function sampleTrails(now) {
  for (const room of rooms.values()) {
    let online = 0;
    for (const m of room.members.values()) if (now - m.lastSeen < config.ONLINE_WINDOW_MS) online += 1;
    room.trail = (room.trail || []).concat([{ t: now, n: online }]).slice(-30);
    room.peak = Math.max(room.peak || 1, online);
  }
}

/**
 * Everything the console shows for one room. Members are anonymous ("Member 1" ...): no nicknames, codes or tokens.
 */
function adminDetail(ref, now) {
  for (const [code, room] of rooms) {
    if (adminRef(code) !== ref) continue;
    refreshRoom(room, now);
    const people = [...room.members.values()].map((m, i) => ({
      label: m.id === room.hostId ? 'Host' : 'Member ' + (i + 1),
      status: m.status,
      focusedMin: Math.round((m.focusedMs || 0) / 60000),
      online: now - m.lastSeen < config.ONLINE_WINDOW_MS,
      joinedAgoMin: Math.max(0, Math.round((now - (m.joinedAt || room.createdAt)) / 60000)),
      lastSeenSec: Math.max(0, Math.round((now - m.lastSeen) / 1000))
    }));
    const ageMin = Math.max(1, Math.round((now - room.createdAt) / 60000));
    const total = people.reduce((n, p) => n + p.focusedMin, 0);
    const byStatus = {};
    for (const p of people) byStatus[p.status] = (byStatus[p.status] || 0) + 1;
    const span = room.endAt - room.startAt;
    return {
      ref,
      codeHint: room.code.slice(0, 2) + '****',
      topic: room.topic,
      status: room.status,
      durationMin: room.durationMin,
      ageMin,
      idleMin: Math.max(0, Math.round((now - room.lastActive) / 60000)),
      progressPct: room.status === 'running' && span > 0 ? Math.min(100, Math.max(0, Math.round(((now - room.startAt) / span) * 100))) : room.status === 'done' ? 100 : 0,
      endsInSec: room.status === 'running' ? Math.max(0, Math.round((room.endAt - now) / 1000)) : null,
      members: people.length,
      online: people.filter((p) => p.online).length,
      peakOnline: room.peak || 1,
      requests: room.hits || 0,
      requestsPerMin: Math.round(((room.hits || 0) / ageMin) * 10) / 10,
      totalFocusMin: total,
      avgFocusMin: people.length ? Math.round(total / people.length) : 0,
      byStatus,
      people,
      trail: room.trail || []
    };
  }
  return null;
}

/** Closes one room by its admin ref. Members find out the next time their app polls (the room is gone). */
function adminClose(ref) {
  for (const [code, room] of rooms) {
    if (adminRef(code) === ref) {
      rooms.delete(code);
      return true;
    }
  }
  return false;
}

/** Closes every finished room. Returns how many were closed. */
function adminCloseDone(now) {
  let n = 0;
  for (const [code, room] of rooms) {
    refreshRoom(room, now);
    if (room.status === 'done') {
      rooms.delete(code);
      n += 1;
    }
  }
  return n;
}

function stats() {
  const byStatus = { lobby: 0, running: 0, done: 0 };
  let members = 0;
  for (const room of rooms.values()) {
    byStatus[room.status] = (byStatus[room.status] || 0) + 1;
    members += room.members.size;
  }
  return { active: rooms.size, members, byStatus };
}

module.exports = {
  _rooms: rooms,
  getRoom, peek, authenticate, view, etagOf, preview, create, join, settings, start, setStatus, leave, cleanup, stats, refreshRoom, sealRoom, restore,
  adminList, adminClose, adminCloseDone, adminDetail, sampleTrails
};
