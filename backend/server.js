'use strict';
/**
 * FocusOS groups backend entry point.
 * Zero dependencies. Developer gifts are saved to GIFTS_KV_URL (Upstash) or GIFTS_FILE when set (see src/gifts.js).
 * Room state lives in memory only: it is lost on restart, redeploy or spin-down
 * (Render's free plan restarts and sleeps services). Clients treat "room not found" as "room ended".
 */
const config = require('./src/config');
const logger = require('./src/logger');
const metrics = require('./src/metrics');
const { server } = require('./src/app');
const gifts = require('./src/gifts');
const groups = require('./src/groups');
const passkeys = require('./src/passkeys');

let shuttingDown = false;
function shutdown(code, reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down', { reason, code });
  gifts.flush().catch(() => {}); // write gifts to storage before the process ends
  groups.flush().catch(() => {}); // and the study groups
  server.close(() => process.exit(code)); // stop accepting, let in-flight requests finish
  setTimeout(() => process.exit(code), 8000).unref();
}

if (require.main === module) {
  process.on('SIGTERM', () => shutdown(0, 'SIGTERM'));
  process.on('SIGINT', () => shutdown(0, 'SIGINT'));
  process.on('uncaughtException', (err) => {
    logger.error('uncaughtException', { message: err.message, stack: err.stack });
    metrics.recordError(err, { route: 'process' });
    shutdown(1, 'uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.error('unhandledRejection', { message: err.message, stack: err.stack });
    metrics.recordError(err, { route: 'process' });
    shutdown(1, 'unhandledRejection');
  });
  passkeys.init();
  gifts.init(); // loads saved gifts in the background; requests before it finishes simply see none
  groups.init(); // same for the study groups
  server.listen(config.PORT, '0.0.0.0', () => {
    logger.info('listening', { port: config.PORT, version: config.VERSION, instance: config.INSTANCE_ID, of: config.INSTANCE_COUNT });
  });
}

module.exports = { server };
