'use strict';
const { sha256Hex } = require('./security');

/** The Evolve logo (same artwork as the app icon): navy tile, teal-to-blue ring, white dot. */
const ICON = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 432 432\" width=\"432\" height=\"432\"><defs><linearGradient id=\"bg\" x1=\"0\" y1=\"0\" x2=\"432\" y2=\"432\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#1B2D6E\"/><stop offset=\"0.5\" stop-color=\"#0D1526\"/><stop offset=\"1\" stop-color=\"#08271F\"/></linearGradient><linearGradient id=\"ring\" x1=\"300\" y1=\"100\" x2=\"125\" y2=\"318\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#32B8DB\"/><stop offset=\"0.55\" stop-color=\"#3B85F5\"/><stop offset=\"1\" stop-color=\"#6EAAFE\"/></linearGradient><radialGradient id=\"glow\" cx=\"216\" cy=\"216\" r=\"150\" gradientUnits=\"userSpaceOnUse\"><stop offset=\"0\" stop-color=\"#1B2F5F\" stop-opacity=\"0.55\"/><stop offset=\"1\" stop-color=\"#1B2F5F\" stop-opacity=\"0\"/></radialGradient></defs><rect width=\"432\" height=\"432\" rx=\"104\" fill=\"url(#bg)\"/><circle cx=\"216\" cy=\"216\" r=\"150\" fill=\"url(#glow)\"/><circle cx=\"216\" cy=\"216\" r=\"92\" fill=\"none\" stroke=\"#2D3B5A\" stroke-width=\"28\"/><path d=\"M216,124 A92,92 0 1,1 124.3,209.1\" fill=\"none\" stroke=\"url(#ring)\" stroke-width=\"28\" stroke-linecap=\"round\"/><circle cx=\"216\" cy=\"216\" r=\"28\" fill=\"#F4F7FB\"/></svg>";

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
