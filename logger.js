'use strict';
const config = require('./config');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** One JSON object per line, easy to search in Render's log viewer. Never log tokens or raw IP addresses. */
function log(level, msg, fields) {
  if ((LEVELS[level] || 0) < (LEVELS[config.LOG_LEVEL] || LEVELS.info)) return;
  const line = JSON.stringify(Object.assign({ t: new Date().toISOString(), level, msg }, fields || {}));
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
}

module.exports = {
  debug: (m, f) => log('debug', m, f),
  info: (m, f) => log('info', m, f),
  warn: (m, f) => log('warn', m, f),
  error: (m, f) => log('error', m, f)
};
