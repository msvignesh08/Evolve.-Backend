'use strict';
const { sha256Hex } = require('./security');

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 108 108"><rect width="108" height="108" rx="24" fill="#0E0E14"/>' +
  '<circle cx="54" cy="54" r="24" fill="none" stroke="#0A84FF" stroke-width="6" stroke-linecap="round" stroke-dasharray="120 40" transform="rotate(-70 54 54)"/>' +
  '<circle cx="54" cy="54" r="6" fill="#64A8FF"/></svg>';

const assets = {
  '/static/icon.svg': { type: 'image/svg+xml', body: ICON, etag: '"' + sha256Hex(ICON).slice(0, 16) + '"' }
};

/** Static files are the only responses a CDN may cache. Everything dynamic is sent with no-store / no-cache. */
function version(pathname) {
  const a = assets[pathname];
  return a ? a.etag.replace(/"/g, '') : '';
}

function serve(req, res, pathname, baseHeaders) {
  const a = assets[pathname];
  if (!a) return false;
  const headers = Object.assign({}, baseHeaders, {
    ETag: a.etag,
    'Cache-Control': 'public, max-age=86400, stale-while-revalidate=604800',
    'Cross-Origin-Resource-Policy': 'cross-origin'
  });
  if (req.headers['if-none-match'] === a.etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  headers['Content-Type'] = a.type;
  headers['Content-Length'] = Buffer.byteLength(a.body);
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : a.body);
  return true;
}

module.exports = { serve, version };
