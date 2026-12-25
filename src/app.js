'use strict';
const http = require('http');
const crypto = require('crypto');
const config = require('./config');
const logger = require('./logger');
const metrics = require('./metrics');
const rooms = require('./rooms');
const admin = require('./admin');
const adminauth = require('./adminauth');
const passkeys = require('./passkeys');
const gifts = require('./gifts');
const groups = require('./groups');
const landing = require('./landing');
const staticFiles = require('./static');
const { HttpError } = require('./errors');
const accounts = require('./accounts');
const { RateLimiter, clientIp, ipHash, securityHeaders } = require('./security');

const limiter = new RateLimiter(config.RATE_LIMIT_PER_MIN);
const createLimiter = new RateLimiter(config.CREATE_LIMIT_PER_MIN);
const joinLimiter = new RateLimiter(config.JOIN_LIMIT_PER_MIN);
// Wrong admin credentials are limited hard (brute force). Signed-in requests only have a generous cap, so the dashboard can refresh every few seconds.
const adminFailLimiter = new RateLimiter(config.ADMIN_LIMIT_PER_MIN);
const adminUseLimiter = new RateLimiter(600);
const passkeyLimiter = new RateLimiter(30);
const giftLimiter = new RateLimiter(config.GIFT_LIMIT_PER_MIN);

const LANDING_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// The admin pages get a fresh random nonce on every response: only the page's own script and style run, an injected one never would.
// (style-src-attr stays open because the page sets small inline style attributes; that cannot run code.)
function adminCsp(nonce) {
  return "default-src 'none'; style-src 'nonce-" + nonce + "'; font-src data:; style-src-attr 'unsafe-inline'; script-src 'nonce-" + nonce + "'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
}
function sendAdminPage(req, res, html) {
  const nonce = crypto.randomBytes(16).toString('base64');
  return sendHtml(req, res, 200, html.split('__NONCE__').join(nonce), adminCsp(nonce));
}

/** Throws unless the request carries the admin token or a passkey session. */
function adminGate(req, ctx, now) {
  const blocked = adminFailLimiter.isLimited(ctx.ip, now);
  if (blocked.limited) throw tooMany(blocked.retryAfterSec);
  if (admin.authorized(req)) {
    const rl = adminUseLimiter.hit(ctx.ip, now);
    if (rl.limited) throw tooMany(rl.retryAfterSec);
    return;
  }
  const f = adminFailLimiter.hit(ctx.ip, now);
  throw f.limited ? tooMany(f.retryAfterSec) : new HttpError(401, 'Unauthorized');
}

function pickRequestId(req) {
  const h = req.headers['x-request-id'];
  return typeof h === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(h) ? h : crypto.randomBytes(8).toString('hex');
}

function send(req, res, status, body, extra) {
  const data = JSON.stringify(body);
  res.writeHead(status, Object.assign(securityHeaders(req), {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store'
  }, extra || {}));
  res.end(data);
}

function sendHtml(req, res, status, html, csp) {
  res.writeHead(status, Object.assign(securityHeaders(req), {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': csp
  }));
  res.end(html);
}

function tooMany(retryAfterSec) {
  return new HttpError(429, 'Too many requests', { 'Retry-After': String(retryAfterSec) });
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (c) => {
      if (tooLarge) return;
      size += c.length;
      if (size > (limit || config.MAX_BODY)) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, 'Body too large', { Connection: 'close' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return;
      if (size === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new HttpError(400, 'JSON object expected'));
        }
        resolve(parsed);
      } catch (e) {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', () => reject(new HttpError(400, 'Request error')));
  });
}

async function handle(req, res, ctx) {
  const now = Date.now();
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    throw new HttpError(400, 'Bad request');
  }
  if (await accounts.handle(req, res, url.pathname, req.method)) return undefined;
  const parts = url.pathname.split('/').filter(Boolean);
  const method = req.method === 'HEAD' ? 'GET' : req.method; // HEAD (uptime monitors, health checks) is answered like GET; Node drops the body

  if (method === 'OPTIONS') {
    ctx.route = 'OPTIONS';
    res.writeHead(204, securityHeaders(req));
    return res.end();
  }

  if ((method === 'GET' || method === 'HEAD') && url.pathname.startsWith('/static/')) {
    ctx.route = 'GET /static';
    if (staticFiles.serve(req, res, url.pathname, securityHeaders(req))) return undefined;
    throw new HttpError(404, 'Not found');
  }

  if (method === 'GET' && url.pathname === '/health') {
    ctx.route = 'GET /health';
    return send(req, res, 200, {
      ok: true,
      rooms: rooms.stats().active,
      groups: groups.stats().active,
      instance: { id: config.INSTANCE_ID, count: config.INSTANCE_COUNT },
      version: config.VERSION
    });
  }

  if (method === 'GET' && url.pathname === '/admin') {
    ctx.route = 'GET /admin';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    return sendAdminPage(req, res, admin.PAGE);
  }

  if (method === 'GET' && url.pathname === '/admin/api/stats') {
    ctx.route = 'GET /admin/api/stats';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    adminGate(req, ctx, now);
    return send(req, res, 200, Object.assign(admin.payload(), { accounts: await accounts.count() }));
  }

  // ---- Admin console: passkeys (WebAuthn). Login endpoints are public but rate limited; registering needs an admin. ----
  if (parts[0] === 'admin' && parts[1] === 'api' && parts[2] === 'passkey') {
    ctx.route = method + ' /admin/api/passkey';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    const sub = parts.slice(3).join('/');
    if (method === 'GET' && sub === 'status') {
      const rl = passkeyLimiter.hit(ctx.ip, now);
      if (rl.limited) throw tooMany(rl.retryAfterSec);
      return send(req, res, 200, { available: passkeys.count() > 0 });
    }
    if (method === 'POST' && sub === 'login/options') {
      const rl = passkeyLimiter.hit(ctx.ip, now);
      if (rl.limited) throw tooMany(rl.retryAfterSec);
      let opts = null;
      try { opts = passkeys.loginOptions(req, now); } catch (e) { opts = null; }
      if (!opts) throw new HttpError(404, 'No passkey is set up');
      return send(req, res, 200, opts);
    }
    if (method === 'POST' && sub === 'login/verify') {
      const blocked = adminFailLimiter.isLimited(ctx.ip, now);
      if (blocked.limited) throw tooMany(blocked.retryAfterSec);
      const body = await readJson(req, 8192);
      try {
        return send(req, res, 200, await passkeys.finishLogin(req, body, now));
      } catch (e) {
        const f = adminFailLimiter.hit(ctx.ip, now);
        logger.warn('passkey login rejected', { reason: String(e && e.message).slice(0, 60) });
        throw f.limited ? tooMany(f.retryAfterSec) : new HttpError(401, 'Passkey rejected');
      }
    }
    adminGate(req, ctx, now);
    if (method === 'POST' && sub === 'register/options') {
      try { return send(req, res, 200, passkeys.registrationOptions(req, now)); } catch (e) { throw new HttpError(e.status || 400, e.status ? e.message : 'Passkeys are not available here'); }
    }
    if (method === 'POST' && sub === 'register/verify') {
      const body = await readJson(req, 16384);
      try { return send(req, res, 201, { ok: true, passkey: await passkeys.finishRegistration(req, body, now) }); } catch (e) { throw new HttpError(e.status || 400, e.status ? e.message : 'Passkey rejected'); }
    }
    throw new HttpError(405, 'Method not allowed');
  }

  if (parts[0] === 'admin' && parts[1] === 'api' && parts[2] === 'passkeys') {
    ctx.route = method + ' /admin/api/passkeys';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    adminGate(req, ctx, now);
    if (method === 'GET' && parts.length === 3) return send(req, res, 200, { passkeys: passkeys.list(), storage: passkeys.storage(), atRisk: passkeys.atRisk() });
    if (method === 'GET' && parts.length === 4 && parts[3] === 'export') return send(req, res, 200, { value: passkeys.exportJson(), count: passkeys.count() });
    if (method === 'DELETE' && parts.length === 4) {
      const removed = await passkeys.remove(String(parts[3]));
      if (removed === 'pinned') throw new HttpError(409, 'This passkey is pinned in the ADMIN_PASSKEYS setting on Render. Remove it there.');
      if (!removed) throw new HttpError(404, 'Passkey not found');
      return send(req, res, 200, { ok: true });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // ---- Admin console: username + password login, forgot password, re-check before gifts ----
  if (parts[0] === 'admin' && parts[1] === 'api' && ['login', 'forgot', 'reset', 'password', 'unlock'].includes(parts[2]) && parts.length === 3) {
    ctx.route = method + ' /admin/api/' + parts[2];
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const blocked = adminFailLimiter.isLimited(ctx.ip, now);
    if (blocked.limited) throw tooMany(blocked.retryAfterSec);
    const fail = (msg) => { const f = adminFailLimiter.hit(ctx.ip, now); throw f.limited ? tooMany(f.retryAfterSec) : new HttpError(401, msg); };
    if (parts[2] === 'login') {
      const body = await readJson(req, 2048);
      const out = adminauth.login(body.username, body.password, now);
      return out ? send(req, res, 200, out) : fail('Wrong username or password');
    }
    if (parts[2] === 'forgot') {
      const rl = passkeyLimiter.hit(ctx.ip, now);
      if (rl.limited) throw tooMany(rl.retryAfterSec);
      const sent = await adminauth.sendCode(now);
      return send(req, res, 200, { ok: true, emailConfigured: adminauth.mailReady(), sent });
    }
    if (parts[2] === 'reset') {
      const body = await readJson(req, 2048);
      let ok = false;
      try { ok = adminauth.useCode(body.code, body.password, now); } catch (e) { throw new HttpError(400, e.message); }
      return ok ? send(req, res, 200, { ok: true }) : fail('That code did not work');
    }
    adminGate(req, ctx, now);
    const body = await readJson(req, 2048);
    if (parts[2] === 'password') {
      try { return send(req, res, 200, { ok: true, saved: adminauth.setPassword(body.password) }); } catch (e) { throw new HttpError(400, e.message); }
    }
    // unlock: the password again, or a passkey login made within the last 2 minutes
    const fresh = body.passkey === true && now - adminauth.sessionIat(req) < 120000;
    if (!(fresh || adminauth.passwordOk(body.password))) fail('Wrong password');
    return send(req, res, 200, adminauth.makeUnlock(now));
  }

  // ---- Admin console: the room server (Bearer ADMIN_TOKEN) ----
  if (parts[0] === 'admin' && parts[1] === 'api' && parts[2] === 'rooms') {
    ctx.route = method + ' /admin/api/rooms';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    adminGate(req, ctx, now);
    if (method === 'GET' && parts.length === 3) {
      return send(req, res, 200, { rooms: rooms.adminList(now), stats: rooms.stats(), limits: admin.limits() });
    }
    if (method === 'POST' && parts.length === 4 && parts[3] === 'close-done') {
      return send(req, res, 200, { ok: true, closed: rooms.adminCloseDone(now) });
    }
    if (method === 'GET' && parts.length === 4) {
      const d = rooms.adminDetail(String(parts[3]), now);
      if (!d) throw new HttpError(404, 'Room not found');
      return send(req, res, 200, d);
    }
    if (method === 'DELETE' && parts.length === 4) {
      if (!rooms.adminClose(String(parts[3]))) throw new HttpError(404, 'Room not found');
      return send(req, res, 200, { ok: true });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // ---- Admin console: study groups (Bearer ADMIN_TOKEN). Names and counts only, never codes, nicknames or tokens. ----
  if (parts[0] === 'admin' && parts[1] === 'api' && parts[2] === 'groups') {
    ctx.route = method + ' /admin/api/groups';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    adminGate(req, ctx, now);
    if (method === 'GET' && parts.length === 3) return send(req, res, 200, { groups: groups.adminList(now), stats: groups.stats() });
    if (method === 'DELETE' && parts.length === 4) {
      if (!groups.adminClose(String(parts[3]))) throw new HttpError(404, 'Group not found');
      return send(req, res, 200, { ok: true });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // ---- Developer gifts: admin side (Bearer ADMIN_TOKEN) ----
  if (method === 'GET' && url.pathname === '/admin/gifts') {
    ctx.route = 'GET /admin/gifts';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    return sendAdminPage(req, res, gifts.PAGE);
  }

  if (parts[0] === 'admin' && parts[1] === 'api' && parts[2] === 'gifts') {
    ctx.route = method + ' /admin/api/gifts';
    if (!admin.enabled()) throw new HttpError(404, 'Not found');
    adminGate(req, ctx, now);
    // A signed-in console session must confirm itself again before touching gifts. The raw ADMIN_TOKEN (scripts) is not asked.
    if (adminauth.isSession(req) && !adminauth.unlockValid(req, now)) throw new HttpError(403, 'locked');
    if (method === 'GET' && parts.length === 3) {
      const fp = url.searchParams.get('fingerprint');
      const filter = { status: url.searchParams.get('status') || '' };
      if (fp) {
        const n = gifts.normalizeFingerprint(fp);
        if (!n) return send(req, res, 200, { gifts: [], stats: gifts.stats() });
        filter.fingerprint = n;
      }
      return send(req, res, 200, { gifts: gifts.listAll(filter), stats: gifts.stats() });
    }
    if (method === 'POST' && parts.length === 3) {
      const body = await readJson(req, 8192);
      return send(req, res, 201, { ok: true, gift: gifts.create(body, now) });
    }
    if (method === 'DELETE' && parts.length === 4) {
      if (!gifts.remove(String(parts[3]))) throw new HttpError(404, 'Gift not found');
      return send(req, res, 200, { ok: true });
    }
    throw new HttpError(405, 'Method not allowed');
  }

  // ---- Developer gifts: phone side. The 12-digit gift ID is the address (cosmetic rewards only). ----
  if (parts[0] === 'api' && parts[1] === 'gifts' && parts.length >= 3) {
    ctx.route = method + ' /api/gifts/:id';
    const rl = giftLimiter.hit(ctx.ip, now);
    if (rl.limited) throw tooMany(rl.retryAfterSec);
    const fp = gifts.normalizeFingerprint(String(parts[2]));
    if (!fp) throw new HttpError(400, 'Gift ID must be 12 characters');
    if (method === 'GET' && parts.length === 3) {
      const includeClaimed = url.searchParams.get('includeClaimed') === '1';
      const list = gifts.list(fp, { includeClaimed, now });
      return send(req, res, 200, { fingerprint: fp, serverTime: new Date(now).toISOString(), count: list.length, gifts: list });
    }
    if (method === 'POST' && parts.length === 4 && parts[3] === 'claim') {
      const body = await readJson(req);
      const claimed = gifts.claim(fp, { giftId: typeof body.giftId === 'string' ? body.giftId : null, claimAll: body.claimAll === true, now });
      return send(req, res, 200, { ok: true, claimedCount: claimed.length, claimed });
    }
    throw new HttpError(404, 'Not found');
  }

  // Invite page shown in the browser
  if (method === 'GET' && parts[0] === 'r' && parts.length === 2) {
    ctx.route = 'GET /r/:code';
    const code = String(parts[1]).toUpperCase();
    const room = /^[A-Z0-9]{6}$/.test(code) ? rooms.peek(code, now) : undefined;
    return sendHtml(req, res, room ? 200 : 404, landing.renderLanding(room, landing.publicBase(req)), LANDING_CSP);
  }

  // Invite page for a study group
  if (method === 'GET' && parts[0] === 'g' && parts.length === 2) {
    ctx.route = 'GET /g/:code';
    const code = String(parts[1]).toUpperCase();
    const group = /^[A-Z0-9]{6}$/.test(code) ? groups.peek(code) : undefined;
    return sendHtml(req, res, group ? 200 : 404, landing.renderGroupLanding(group, landing.publicBase(req)), LANDING_CSP);
  }

  // ---- Study groups: a leaderboard of personal study time. Independent of rooms. ----
  if (parts[0] === 'groups') {
    if (parts.length === 1) {
      ctx.route = 'POST /groups';
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
      const rl = createLimiter.hit(ctx.ip, now);
      if (rl.limited) throw tooMany(rl.retryAfterSec);
      const { group, member, token } = groups.create(await readJson(req), now);
      return send(req, res, 201, { code: group.code, memberId: member.id, token, group: groups.view(group, member.id, now) });
    }
    const group = groups.getGroup(parts[1]);
    const gaction = parts[2];
    if (parts.length === 2) {
      ctx.route = 'GET /groups/:code';
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
      const member = groups.authenticate(group, req.headers, now);
      const v = groups.view(group, member.id, now);
      const etag = groups.etagOf(v);
      const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, Object.assign(securityHeaders(req), headers));
        return res.end();
      }
      return send(req, res, 200, v, headers);
    }
    if (parts.length !== 3) throw new HttpError(404, 'Not found');
    if (method === 'GET' && gaction === 'preview') {
      ctx.route = 'GET /groups/:code/preview';
      return send(req, res, 200, groups.preview(group));
    }
    if (method !== 'POST') throw new HttpError(404, 'Not found');
    ctx.route = 'POST /groups/:code/' + String(gaction).slice(0, 12);
    if (gaction === 'join') {
      const rl = joinLimiter.hit(ctx.ip, now);
      if (rl.limited) throw tooMany(rl.retryAfterSec);
      const { member, token } = groups.join(group, await readJson(req), now);
      return send(req, res, 201, { code: group.code, memberId: member.id, token, group: groups.view(group, member.id, now) });
    }
    const gmember = groups.authenticate(group, req.headers, now);
    if (gaction === 'sync') {
      groups.sync(group, gmember, await readJson(req), now);
      return send(req, res, 200, groups.view(group, gmember.id, now));
    }
    if (gaction === 'settings') {
      groups.settings(group, gmember, await readJson(req));
      return send(req, res, 200, groups.view(group, gmember.id, now));
    }
    if (gaction === 'leave') {
      groups.leave(group, gmember);
      return send(req, res, 200, { ok: true });
    }
    throw new HttpError(404, 'Not found');
  }

  if (parts[0] !== 'rooms') throw new HttpError(404, 'Not found');

  // POST /rooms/restore  (a member's phone puts a room back after the server restarted; see backup.js)
  if (parts.length === 2 && parts[1] === 'restore') {
    ctx.route = 'POST /rooms/restore';
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const rl = joinLimiter.hit(ctx.ip, now);
    if (rl.limited) throw tooMany(rl.retryAfterSec);
    const body = await readJson(req, config.MAX_RESTORE_BODY);
    const out = rooms.restore(body.backup, req.headers, now);
    out.room.lastActive = now;
    if (out.restored) logger.info('room restored', { code: out.room.code });
    return send(req, res, 200, Object.assign(rooms.view(out.room, out.member.id, now), { restored: out.restored, backup: rooms.sealRoom(out.room, now) }), { ETag: rooms.etagOf(rooms.view(out.room, out.member.id, now)) });
  }

  // POST /rooms
  if (parts.length === 1) {
    ctx.route = 'POST /rooms';
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed');
    const rl = createLimiter.hit(ctx.ip, now);
    if (rl.limited) throw tooMany(rl.retryAfterSec);
    const body = await readJson(req);
    const { room, member, token } = rooms.create(body, now);
    return send(req, res, 201, { code: room.code, memberId: member.id, token, room: rooms.view(room, member.id, now), backup: rooms.sealRoom(room, now) });
  }

  const room = rooms.getRoom(parts[1], now);
  const action = parts[2];

  // GET /rooms/:code  (polling; supports ETag so unchanged rooms cost almost no data)
  if (parts.length === 2) {
    ctx.route = 'GET /rooms/:code';
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed');
    const member = rooms.authenticate(room, req.headers, now);
    room.lastActive = now;
    const v = rooms.view(room, member.id, now);
    const etag = rooms.etagOf(v);
    const headers = { ETag: etag, 'Cache-Control': 'private, no-cache' };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, Object.assign(securityHeaders(req), headers));
      return res.end();
    }
    return send(req, res, 200, Object.assign({}, v, { backup: rooms.sealRoom(room, now) }), headers);
  }

  if (parts.length !== 3) throw new HttpError(404, 'Not found');

  // GET /rooms/:code/preview  (no auth: lets an invitee see who is in the room before joining)
  if (method === 'GET' && action === 'preview') {
    ctx.route = 'GET /rooms/:code/preview';
    return send(req, res, 200, rooms.preview(room));
  }

  if (method !== 'POST') throw new HttpError(404, 'Not found');
  ctx.route = 'POST /rooms/:code/' + String(action).slice(0, 12);

  if (action === 'join') {
    const rl = joinLimiter.hit(ctx.ip, now);
    if (rl.limited) throw tooMany(rl.retryAfterSec);
    const body = await readJson(req);
    const { member, token } = rooms.join(room, body, now);
    return send(req, res, 201, { code: room.code, memberId: member.id, token, room: rooms.view(room, member.id, now), backup: rooms.sealRoom(room, now) });
  }

  const member = rooms.authenticate(room, req.headers, now);
  room.lastActive = now;

  if (action === 'settings') {
    rooms.settings(room, member, await readJson(req));
    return send(req, res, 200, rooms.view(room, member.id, now));
  }
  if (action === 'start') {
    rooms.start(room, member, now);
    return send(req, res, 200, rooms.view(room, member.id, now));
  }
  if (action === 'status') {
    rooms.setStatus(room, member, await readJson(req), now);
    return send(req, res, 200, rooms.view(room, member.id, now));
  }
  if (action === 'leave') {
    rooms.leave(room, member);
    return send(req, res, 200, { ok: true });
  }
  throw new HttpError(404, 'Not found');
}

const server = http.createServer((req, res) => {
  const t0 = process.hrtime.bigint();
  const requestId = pickRequestId(req);
  res.setHeader('X-Request-Id', requestId);
  const ip = clientIp(req, config.TRUST_PROXY_HOPS);
  const ctx = { requestId, route: 'unmatched', ip };

  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    metrics.recordRequest(ctx.route, res.statusCode, ms);
    const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'debug';
    logger[level]('request', { id: requestId, method: req.method, route: ctx.route, status: res.statusCode, ms: Math.round(ms), ip: ipHash(ip) });
  });

  const rl = limiter.hit(ip);
  if (rl.limited) {
    ctx.route = 'rate-limited';
    return send(req, res, 429, { error: 'Too many requests' }, { 'Retry-After': String(rl.retryAfterSec) });
  }

  handle(req, res, ctx).catch((err) => {
    if (err instanceof HttpError) return send(req, res, err.status, { error: err.message }, err.headers);
    logger.error('unhandled error', { id: requestId, route: ctx.route, message: String(err && err.message), stack: err && err.stack });
    metrics.recordError(err, ctx);
    if (!res.headersSent) return send(req, res, 500, { error: 'Server error', requestId });
    res.end();
    return undefined;
  });
});

// A proxy's idle timeout must be shorter than ours, otherwise reused connections break with 502s.
server.keepAliveTimeout = 65000;
server.headersTimeout = 10000;
server.maxHeadersCount = 60; // a request with hundreds of headers is an attack, not a browser
server.requestTimeout = 15000;

const cleanup = setInterval(() => {
  const removed = rooms.cleanup(Date.now());
  const groupsRemoved = groups.cleanup(Date.now());
  limiter.sweep();
  createLimiter.sweep();
  joinLimiter.sweep();
  adminFailLimiter.sweep();
  adminUseLimiter.sweep();
  passkeyLimiter.sweep();
  giftLimiter.sweep();
  if (removed > 0) logger.info('expired rooms removed', { removed });
  if (groupsRemoved > 0) logger.info('idle groups removed', { removed: groupsRemoved });
}, 5 * 60 * 1000);
cleanup.unref();

module.exports = { server };
