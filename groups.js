'use strict';
/**
 * Study groups: a leaderboard of PERSONAL study time. Not related to rooms.
 *
 * A room is a live session that everyone starts together. A group is a standing circle of friends: every phone reports how long
 * its owner studied each day with the app's own timer (alone or in a room, it is all the same study time), and the group ranks
 * the members by today, the last 7 days and all time. Nobody has to be online at the same time.
 *
 * What a phone reports: whole minutes per local day for the last ~60 days, plus one number for everything older.
 * The server never sees what was studied, only minutes per day. Each sync REPLACES that phone's days, so a phone can always
 * correct itself and nothing is counted twice.
 *
 * Storage (Render's free plan has no disk and restarts often, so memory alone would lose every group):
 *   1. GIFTS_KV_URL + GIFTS_KV_TOKEN  the same Upstash REST database the gifts use. One key per group plus an index key.
 *   2. GIFTS_FILE                      a file next to it (groups.json) on a disk or on your own machine.
 *   3. neither                         memory only (groups vanish on restart). Fine for testing.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const logger = require('./logger');
const { HttpError } = require('./errors');
const { sha256Hex, newToken, tokenMatches, cleanText } = require('./security');

const MAX_GROUPS = parseInt(process.env.MAX_GROUPS, 10) > 0 ? parseInt(process.env.MAX_GROUPS, 10) : 2000;
const MAX_MEMBERS = 30;
const KEEP_DAYS = 62; // days of history a phone may report
const MAX_DAY_MIN = 20 * 60; // nobody studies more than 20 h in one day
const MAX_OLDER_MIN = 2000000; // about 33 000 h
const STUDYING_FRESH_MS = 3 * 60 * 1000; // "studying now" is only believed for this long after the last report
const ONLINE_MS = 15 * 60 * 1000;
const GROUP_IDLE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const SAVE_DELAY_MS = 20 * 1000; // study time changes every minute: write at most this often
const INDEX_KEY = 'evolve-groups-index-v1';
const groupKey = (code) => 'evolve-group-v1:' + code;
const STATUSES = new Set(['focusing', 'paused', 'idle']);
const ALPHA = config.CODE_ALPHABET;
const DAY_MS = 86400000;

const groups = new Map(); // code -> group
const dirty = new Set();
const deleted = new Set();
let loaded = false;
let saveTimer = null;
let saving = Promise.resolve();
const lastSaved = new Map(); // code -> JSON text that is in storage, to skip writes that change nothing

const backend = () => (config.GIFTS_KV_URL && config.GIFTS_KV_TOKEN ? 'upstash' : config.GIFTS_FILE ? 'file' : 'memory');
const groupsFile = () => path.join(path.dirname(config.GIFTS_FILE), 'groups.json');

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

function serialize(group) {
  return JSON.stringify({
    v: 1,
    code: group.code,
    name: group.name,
    hostId: group.hostId,
    createdAt: group.createdAt,
    lastActive: group.lastActive,
    members: Array.from(group.members.values()).map((m) => ({
      id: m.id, tokenHash: m.tokenHash, nickname: m.nickname, joinedAt: m.joinedAt, tzOffsetMin: m.tzOffsetMin,
      days: m.days, olderMin: m.olderMin, updatedAt: m.updatedAt
    }))
  });
}

function deserialize(text) {
  const o = JSON.parse(text);
  if (!o || o.v !== 1 || !/^[A-Z0-9]{6}$/.test(String(o.code)) || !Array.isArray(o.members)) return null;
  const group = {
    code: o.code,
    name: cleanText(o.name, 40) || 'Study group',
    hostId: String(o.hostId || ''),
    createdAt: Number(o.createdAt) || Date.now(),
    lastActive: Number(o.lastActive) || Date.now(),
    members: new Map()
  };
  for (const m of o.members) {
    if (!m || typeof m.id !== 'string' || typeof m.tokenHash !== 'string') continue;
    group.members.set(m.id, {
      id: m.id,
      tokenHash: m.tokenHash,
      nickname: cleanText(m.nickname, 20) || 'Member',
      joinedAt: Number(m.joinedAt) || group.createdAt,
      tzOffsetMin: clampInt(m.tzOffsetMin, -840, 840, 0),
      days: cleanDays(m.days),
      olderMin: clampInt(m.olderMin, 0, MAX_OLDER_MIN, 0),
      updatedAt: Number(m.updatedAt) || 0,
      status: 'idle',
      lastSeen: 0
    });
  }
  if (group.members.size === 0) return null;
  if (!group.members.has(group.hostId)) group.hostId = group.members.keys().next().value;
  return group;
}

async function load() {
  try {
    if (backend() === 'upstash') {
      const j = await kv('GET', '/get/' + INDEX_KEY);
      const codes = typeof j.result === 'string' ? JSON.parse(j.result) : [];
      const list = Array.isArray(codes) ? codes.filter((c) => /^[A-Z0-9]{6}$/.test(String(c))) : [];
      for (let i = 0; i < list.length; i += 8) {
        await Promise.all(list.slice(i, i + 8).map(async (code) => {
          try {
            const r = await kv('GET', '/get/' + groupKey(code));
            if (typeof r.result !== 'string') return;
            const g = deserialize(r.result);
            if (g) { groups.set(g.code, g); lastSaved.set(g.code, r.result); }
          } catch (e) {
            logger.error('group load failed', { message: String(e && e.message) });
          }
        }));
      }
    } else if (backend() === 'file' && fs.existsSync(groupsFile())) {
      const arr = JSON.parse(fs.readFileSync(groupsFile(), 'utf8'));
      if (Array.isArray(arr)) {
        for (const text of arr) {
          const g = typeof text === 'string' ? deserialize(text) : null;
          if (g) { groups.set(g.code, g); lastSaved.set(g.code, text); }
        }
      }
    }
    logger.info('groups loaded', { count: groups.size, storage: backend() });
  } catch (e) {
    logger.error('groups load failed', { message: String(e && e.message), storage: backend() });
  }
  loaded = true;
}

async function persist() {
  if (backend() === 'upstash') {
    const touched = Array.from(dirty);
    const gone = Array.from(deleted);
    dirty.clear();
    deleted.clear();
    let indexChanged = gone.length > 0;
    try {
      for (const code of touched) {
        const g = groups.get(code);
        if (!g) continue;
        const text = serialize(g);
        if (lastSaved.get(code) === text) continue; // nothing changed since the last write
        if (!lastSaved.has(code)) indexChanged = true;
        await kv('POST', '/set/' + groupKey(code), text);
        lastSaved.set(code, text);
      }
      for (const code of gone) {
        await kv('POST', '/set/' + groupKey(code), 'null'); // a tombstone: the group is also dropped from the index
        lastSaved.delete(code);
      }
      if (indexChanged) await kv('POST', '/set/' + INDEX_KEY, JSON.stringify(Array.from(groups.keys())));
    } catch (e) {
      for (const c of touched) dirty.add(c); // try again next time
      for (const c of gone) deleted.add(c);
      throw e;
    }
  } else if (backend() === 'file') {
    dirty.clear();
    deleted.clear();
    const list = Array.from(groups.values()).map(serialize);
    fs.mkdirSync(path.dirname(groupsFile()), { recursive: true });
    const tmp = groupsFile() + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(list));
    fs.renameSync(tmp, groupsFile());
  }
}

function markDirty(code) {
  if (backend() === 'memory') return;
  dirty.add(code);
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saving = saving.then(persist).catch((e) => logger.error('groups save failed', { message: String(e && e.message) }));
  }, SAVE_DELAY_MS);
  saveTimer.unref();
}

/** Writes everything now (shutdown and tests). */
async function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (backend() === 'memory') return;
  saving = saving.then(persist).catch((e) => logger.error('groups save failed', { message: String(e && e.message) }));
  await saving;
}

let readyPromise = Promise.resolve();
function init() {
  readyPromise = load();
  return readyPromise;
}
const ready = () => readyPromise;

// ---------- helpers ----------
function clampInt(value, min, max, fallback) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : NaN;
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** { "20450": 95, ... } with only sane entries. */
function cleanDays(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    const day = Number(k);
    const min = clampInt(v, 0, MAX_DAY_MIN, 0);
    if (Number.isInteger(day) && day > 0 && min > 0) out[day] = min;
  }
  return out;
}

const localDay = (now, tzOffsetMin) => Math.floor((now + tzOffsetMin * 60000) / DAY_MS);

function newCode() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const buf = crypto.randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i++) code += ALPHA[buf[i] % ALPHA.length];
    if (!groups.has(code)) return code;
  }
  return null;
}

function newMember(nickname, now) {
  const token = newToken();
  const member = {
    id: crypto.randomBytes(6).toString('hex'),
    tokenHash: sha256Hex(token),
    nickname,
    joinedAt: now,
    tzOffsetMin: 0,
    days: {},
    olderMin: 0,
    updatedAt: 0,
    status: 'idle',
    lastSeen: now
  };
  return { member, token };
}

function totalMin(m) {
  let t = m.olderMin;
  for (const v of Object.values(m.days)) t += v;
  return t;
}

/**
 * Takes a phone's report: { tzOffsetMin, days: [[day, minutes], ...], olderMin, status }.
 * The days REPLACE what was stored, so a phone that corrects its numbers can never end up counted twice.
 */
function applyReport(member, body, now) {
  if (body.tzOffsetMin !== undefined) member.tzOffsetMin = clampInt(body.tzOffsetMin, -840, 840, member.tzOffsetMin);
  const before = totalMin(member);
  if (body.days !== undefined) {
    if (!Array.isArray(body.days) || body.days.length > KEEP_DAYS + 3) throw new HttpError(400, 'days must be a list of [day, minutes] pairs');
    const today = localDay(now, member.tzOffsetMin);
    const days = {};
    for (const pair of body.days) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new HttpError(400, 'days must be a list of [day, minutes] pairs');
      const day = pair[0];
      const min = clampInt(pair[1], 0, MAX_DAY_MIN, 0);
      if (!Number.isInteger(day) || day < today - KEEP_DAYS || day > today + 1) continue; // too old or in the future: ignore
      if (min > 0) days[day] = Math.max(days[day] || 0, min);
    }
    member.days = days;
  }
  if (body.olderMin !== undefined) member.olderMin = clampInt(body.olderMin, 0, MAX_OLDER_MIN, member.olderMin);
  if (typeof body.status === 'string' && STATUSES.has(body.status)) member.status = body.status;
  if (totalMin(member) > before) member.updatedAt = now;
  member.lastSeen = now;
}

function memberView(m, hostId, now) {
  const today = localDay(now, m.tzOffsetMin);
  let week = 0;
  for (let d = today - 6; d <= today; d++) week += m.days[d] || 0;
  const fresh = now - m.lastSeen < STUDYING_FRESH_MS;
  return {
    id: m.id,
    nickname: m.nickname,
    status: fresh && (m.status === 'focusing' || m.status === 'paused') ? m.status : 'idle',
    focusedMs: 0,
    updatedAt: m.updatedAt || 0,
    online: now - m.lastSeen < ONLINE_MS,
    isHost: m.id === hostId,
    todayMs: (m.days[today] || 0) * 60000,
    weekMs: week * 60000,
    totalMs: totalMin(m) * 60000,
    rounds: 0
  };
}

function view(group, memberId, now) {
  return {
    code: group.code,
    name: group.name,
    serverNow: now,
    hostId: group.hostId,
    youAre: memberId,
    members: Array.from(group.members.values()).map((m) => memberView(m, group.hostId, now))
  };
}

/** Strong validator for HTTP caching: changes whenever anything a client displays changes (serverNow excluded). */
function etagOf(v) {
  const copy = Object.assign({}, v, { serverNow: 0 });
  return '"' + sha256Hex(JSON.stringify(copy)).slice(0, 24) + '"';
}

function preview(group) {
  const names = Array.from(group.members.values()).map((m) => m.nickname);
  return { code: group.code, name: group.name, memberCount: names.length, members: names };
}

// ---------- operations ----------
function getGroup(code) {
  const group = groups.get(String(code).toUpperCase());
  if (!group) throw new HttpError(404, 'Group not found');
  return group;
}

/** Look a group up without failing (the public invite page). */
function peek(code) {
  return groups.get(String(code).toUpperCase());
}

function authenticate(group, headers, now) {
  const id = headers['x-member-id'];
  const token = headers['x-token'];
  const member = typeof id === 'string' ? group.members.get(id) : undefined;
  if (!member || !tokenMatches(member.tokenHash, token)) throw new HttpError(401, 'Not a member of this group');
  member.lastSeen = now;
  return member;
}

function create(body, now) {
  if (groups.size >= MAX_GROUPS) throw new HttpError(503, 'Server is full, try again later');
  const nickname = cleanText(body.nickname, 20);
  if (!nickname) throw new HttpError(400, 'nickname required');
  const code = newCode();
  if (!code) throw new HttpError(503, 'Could not allocate a group code');
  const group = {
    code,
    name: cleanText(body.name, 40) || nickname + "'s group",
    hostId: '',
    createdAt: now,
    lastActive: now,
    members: new Map()
  };
  const { member, token } = newMember(nickname, now);
  applyReport(member, body, now);
  group.hostId = member.id;
  group.members.set(member.id, member);
  groups.set(code, group);
  markDirty(code);
  return { group, member, token };
}

function join(group, body, now) {
  const nickname = cleanText(body.nickname, 20);
  if (!nickname) throw new HttpError(400, 'nickname required');
  if (group.members.size >= MAX_MEMBERS) throw new HttpError(409, 'Group is full');
  for (const m of group.members.values()) {
    if (m.nickname.toLowerCase() === nickname.toLowerCase()) throw new HttpError(409, 'Nickname already taken in this group');
  }
  const { member, token } = newMember(nickname, now);
  applyReport(member, body, now);
  group.members.set(member.id, member);
  group.lastActive = now;
  markDirty(group.code);
  return { member, token };
}

/** A phone's regular report. Returns nothing: the caller sends the fresh view back in the same answer. */
function sync(group, member, body, now) {
  if (body.nickname !== undefined) {
    const nick = cleanText(body.nickname, 20);
    if (nick && nick !== member.nickname) {
      for (const m of group.members.values()) {
        if (m.id !== member.id && m.nickname.toLowerCase() === nick.toLowerCase()) throw new HttpError(409, 'Nickname already taken in this group');
      }
      member.nickname = nick;
      markDirty(group.code);
    }
  }
  const beforeText = JSON.stringify([member.days, member.olderMin, member.tzOffsetMin]);
  applyReport(member, body, now);
  group.lastActive = now;
  if (beforeText !== JSON.stringify([member.days, member.olderMin, member.tzOffsetMin])) markDirty(group.code);
}

function settings(group, member, body) {
  if (member.id !== group.hostId) throw new HttpError(403, 'Only the host can do this');
  if (body.name !== undefined) {
    const name = cleanText(body.name, 40);
    if (!name) throw new HttpError(400, 'name required');
    group.name = name;
    markDirty(group.code);
  }
}

function leave(group, member) {
  group.members.delete(member.id);
  if (group.members.size === 0) {
    groups.delete(group.code);
    dirty.delete(group.code);
    deleted.add(group.code);
    if (backend() !== 'memory') markDirty('');
    return;
  }
  if (group.hostId === member.id) group.hostId = group.members.keys().next().value;
  markDirty(group.code);
}

function cleanup(now) {
  let removed = 0;
  for (const [code, group] of groups) {
    let lastSeen = 0;
    for (const m of group.members.values()) lastSeen = Math.max(lastSeen, m.lastSeen, m.updatedAt);
    const idle = now - Math.max(group.lastActive, lastSeen);
    if (idle > GROUP_IDLE_TTL_MS) {
      groups.delete(code);
      dirty.delete(code);
      deleted.add(code);
      removed += 1;
    }
  }
  if (removed > 0) markDirty('');
  return removed;
}

// ---------- admin ----------
const adminRef = (code) => sha256Hex('admin-ref-group:' + code).slice(0, 12);

function adminList(now) {
  const out = [];
  for (const g of groups.values()) {
    let online = 0;
    for (const m of g.members.values()) if (now - m.lastSeen < ONLINE_MS) online += 1;
    out.push({
      ref: adminRef(g.code),
      codeHint: g.code.slice(0, 2) + '****',
      name: g.name,
      members: g.members.size,
      online,
      ageDays: Math.max(0, Math.round((now - g.createdAt) / DAY_MS)),
      idleDays: Math.max(0, Math.round((now - g.lastActive) / DAY_MS))
    });
  }
  return out.sort((a, b) => a.idleDays - b.idleDays);
}

function adminClose(ref) {
  for (const [code] of groups) {
    if (adminRef(code) === ref) {
      groups.delete(code);
      dirty.delete(code);
      deleted.add(code);
      markDirty('');
      return true;
    }
  }
  return false;
}

function stats() {
  let members = 0;
  for (const g of groups.values()) members += g.members.size;
  return { active: groups.size, members, storage: backend(), loaded };
}

/** Forgets everything in memory (tests simulate a restart with this). Storage is not touched. */
function reset() {
  groups.clear(); dirty.clear(); deleted.clear(); lastSaved.clear();
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  loaded = false;
}

module.exports = {
  _groups: groups, reset,
  init, ready, flush, getGroup, peek, authenticate, view, etagOf, preview, create, join, sync, settings, leave, cleanup, stats,
  adminList, adminClose, localDay, MAX_MEMBERS, KEEP_DAYS
};
