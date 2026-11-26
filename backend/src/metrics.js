'use strict';
/** In-memory counters for the admin dashboard. No personal data: only routes, status codes and timings. */
const startedAt = Date.now();
const BUCKETS = 30;
const LAT_MAX = 500;
const ERR_MAX = 50;

const state = {
  total: 0,
  byClass: { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 },
  byRoute: new Map(),
  notModified: 0,
  rateLimited: 0,
  errors: 0
};
const latencies = [];
const errorRing = [];
let perMinute = new Array(BUCKETS).fill(0);
let curMinute = Math.floor(Date.now() / 60000);

function advance(now) {
  const m = Math.floor(now / 60000);
  const gap = m - curMinute;
  if (gap <= 0) return;
  perMinute = gap >= BUCKETS ? new Array(BUCKETS).fill(0) : perMinute.slice(gap).concat(new Array(gap).fill(0));
  curMinute = m;
}

function recordRequest(route, status, ms, now) {
  now = now || Date.now();
  advance(now);
  state.total += 1;
  perMinute[BUCKETS - 1] += 1;
  const cls = Math.floor(status / 100) + 'xx';
  if (state.byClass[cls] !== undefined) state.byClass[cls] += 1;
  if (status === 304) state.notModified += 1;
  if (status === 429) state.rateLimited += 1;
  state.byRoute.set(route, (state.byRoute.get(route) || 0) + 1);
  if (state.byRoute.size > 200) state.byRoute.clear();
  latencies.push(ms);
  if (latencies.length > LAT_MAX) latencies.shift();
}

function recordError(err, ctx) {
  state.errors += 1;
  const stack = err && err.stack ? String(err.stack).split('\n').slice(0, 5).join('\n') : '';
  errorRing.push({
    t: new Date().toISOString(),
    id: (ctx && ctx.requestId) || '',
    route: (ctx && ctx.route) || '',
    message: String((err && err.message) || err).slice(0, 200),
    stack
  });
  if (errorRing.length > ERR_MAX) errorRing.shift();
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function snapshot(extra) {
  advance(Date.now());
  const sorted = latencies.slice().sort((a, b) => a - b);
  const mem = process.memoryUsage();
  const topRoutes = Array.from(state.byRoute.entries()).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([route, count]) => ({ route, count }));
  return Object.assign({
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    memory: { rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576) },
    requests: {
      total: state.total,
      perMinute: perMinute.slice(),
      byClass: Object.assign({}, state.byClass),
      notModified: state.notModified,
      rateLimited: state.rateLimited,
      errors: state.errors
    },
    latency: {
      count: sorted.length,
      p50: +percentile(sorted, 50).toFixed(2),
      p95: +percentile(sorted, 95).toFixed(2),
      p99: +percentile(sorted, 99).toFixed(2)
    },
    topRoutes,
    errors: errorRing.slice().reverse()
  }, extra || {});
}

module.exports = { recordRequest, recordError, snapshot, percentile };
