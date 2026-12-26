'use strict';
const config = require('./config');
const rooms = require('./rooms');
const staticFiles = require('./static');

const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function publicBase(req) {
  if (config.PUBLIC_BASE_URL) return config.PUBLIC_BASE_URL;
  // Only the Host header: X-Forwarded-Host can be set by anyone, so trusting it lets a stranger rewrite the links on this page.
  const hostHeader = String(req.headers.host || '');
  const host = /^[A-Za-z0-9.\-:]{1,100}$/.test(hostHeader) ? hostHeader : 'localhost';
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'http' ? 'http' : 'https';
  return proto + '://' + host;
}

const PAGE_CSS = `
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;
background:radial-gradient(900px 500px at 15% 0%,rgba(10,132,255,.35),transparent 60%),radial-gradient(700px 500px at 100% 60%,rgba(94,92,230,.30),transparent 60%),#000;
color:#f4f4f8;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif}
.card{width:100%;max-width:400px;padding:26px;border-radius:30px;background:linear-gradient(160deg,rgba(255,255,255,.13),rgba(255,255,255,.04));
border:1px solid rgba(255,255,255,.22);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);box-shadow:0 20px 60px rgba(0,0,0,.5)}
.logo{display:block;border-radius:12px;margin-bottom:14px}
.kicker{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#9a9aae;font-weight:600}
h1{margin:8px 0 4px;font-size:28px;line-height:1.15;word-wrap:break-word}
.sub{color:#c9c9d6;font-size:15px;margin:0 0 16px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 18px}
.chip{padding:7px 12px;border-radius:999px;background:rgba(255,255,255,.10);border:1px solid rgba(255,255,255,.14);font-size:14px}
.meta{font-size:14px;color:#c9c9d6;margin:0 0 6px}
.btn{display:block;text-align:center;text-decoration:none;color:#fff;font-weight:600;font-size:17px;padding:15px 20px;border-radius:999px;
background:linear-gradient(#409cff,#0a84ff);border:1px solid rgba(255,255,255,.35);box-shadow:inset 0 1px 0 rgba(255,255,255,.35)}
.btn2{display:block;text-align:center;text-decoration:none;color:#64a8ff;font-weight:600;font-size:15px;padding:12px;margin-top:10px}
.note{font-size:13px;color:#9a9aae;margin:14px 0 0;text-align:center}
.code{font-size:26px;letter-spacing:.3em;font-weight:700;text-align:center;margin:6px 0}
`;

const HEAD = (title) => '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<meta name="robots" content="noindex"><title>' + esc(title) + '</title><style>' + PAGE_CSS + '</style></head><body>';

function renderLanding(room, base) {
  const logo = '<img class="logo" src="/static/icon.svg?v=' + staticFiles.version('/static/icon.svg') + '" width="44" height="44" alt="">';
  if (!room) {
    return HEAD('Evolve room') + '<div class="card">' + logo + '<div class="kicker">Evolve</div>' +
      '<h1>Room not available</h1><p class="sub">This room has ended, or the server restarted and lost it. Ask your friend for a new link.</p></div></body></html>';
  }
  const v = rooms.preview(room);
  const deep = 'join?code=' + encodeURIComponent(v.code) + '&server=' + encodeURIComponent(base);
  let intentUrl = 'intent://' + deep + '#Intent;scheme=focusos;package=' + config.APP_PACKAGE + ';';
  if (config.APP_DOWNLOAD_URL) intentUrl += 'S.browser_fallback_url=' + encodeURIComponent(config.APP_DOWNLOAD_URL) + ';';
  intentUrl += 'end';
  const lobby = v.status === 'lobby';
  const chips = v.members.map((n) => '<span class="chip">' + esc(n) + '</span>').join('');
  const jsUrl = JSON.stringify(intentUrl).replace(/</g, '\\u003c');
  const getApp = config.APP_DOWNLOAD_URL
    ? '<a class="btn2" href="' + esc(config.APP_DOWNLOAD_URL) + '">Don\'t have Evolve? Get the app</a>'
    : '<p class="note">Don\'t have Evolve yet? Install it first, then come back and tap Join.</p>';
  return HEAD('Join ' + v.topic + ' on Evolve') +
    '<div class="card">' + logo + '<div class="kicker">Study room invite</div>' +
    '<h1>Join &ldquo;' + esc(v.topic) + '&rdquo;?</h1>' +
    '<p class="sub">Hosted by <b>' + esc(v.host) + '</b> &middot; ' + v.durationMin + ' min</p>' +
    '<p class="meta">' + v.memberCount + (v.memberCount === 1 ? ' person is' : ' people are') + ' in the room:</p>' +
    '<div class="chips">' + chips + '</div>' +
    (lobby
      ? '<a class="btn" href="' + esc(intentUrl) + '">Join in Evolve</a>' + getApp +
        '<p class="note">Or open Evolve &rarr; Rooms &rarr; Join with a code</p><div class="code">' + esc(v.code) + '</div>'
      : '<p class="sub">This session has already started, so new people can&rsquo;t join. Ask the host for a new room.</p>') +
    '</div>' +
    (lobby ? '<script>setTimeout(function(){location.href=' + jsUrl + ';},700);</script>' : '') +
    '</body></html>';
}

/** Invite page of a study group: shows who is in it and the code to type in the app (Groups > Join with a code). */
function renderGroupLanding(group, base) {
  const groups = require('./groups');
  const logo = '<img class="logo" src="/static/icon.svg?v=' + staticFiles.version('/static/icon.svg') + '" width="44" height="44" alt="">';
  if (!group) {
    return HEAD('Evolve study group') + '<div class="card">' + logo + '<div class="kicker">Evolve</div>' +
      '<h1>Group not found</h1><p class="sub">Check the code with your friend. Groups on a free server can also be lost if it was reset.</p></div></body></html>';
  }
  const v = groups.preview(group);
  const chips = v.members.map((n) => '<span class="chip">' + esc(n) + '</span>').join('');
  const getApp = config.APP_DOWNLOAD_URL
    ? '<a class="btn" href="' + esc(config.APP_DOWNLOAD_URL) + '">Get Evolve</a>'
    : '<p class="note">Install Evolve first, then come back to this code.</p>';
  return HEAD('Join ' + v.name + ' on Evolve') +
    '<div class="card">' + logo + '<div class="kicker">Study group invite</div>' +
    '<h1>Join &ldquo;' + esc(v.name) + '&rdquo;?</h1>' +
    '<p class="sub">Your own study time from the Evolve timer lands on this leaderboard.</p>' +
    '<p class="meta">' + v.memberCount + (v.memberCount === 1 ? ' person is' : ' people are') + ' in the group:</p>' +
    '<div class="chips">' + chips + '</div>' + getApp +
    '<p class="note">In Evolve open Groups &rarr; Join with a code and type</p><div class="code">' + esc(v.code) + '</div>' +
    '<p class="note">Server: ' + esc(base) + '</p></div></body></html>';
}

module.exports = { renderLanding, renderGroupLanding, publicBase, esc };
