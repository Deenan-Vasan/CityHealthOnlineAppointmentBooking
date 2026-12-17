'use strict';

require('dotenv').config();
const path = require('node:path');
const { realpathSync, lstatSync } = require('node:fs');
const { createApp } = require('./backend/app');
const { createStore } = require('./backend/db/store');
const { loadConfig } = require('./backend/config');

function log(level, message, details = {}) {
  console[level](JSON.stringify({ at: new Date().toISOString(), level, message, ...details }));
}

const logger = {
  info: (message, details) => log('info', message, details),
  warn: (message, details) => log('warn', message, details),
  error: (message, details) => log('error', message, details),
};

function start(config) {
  if (config.production) {
    const directory = realpathSync(path.dirname(config.databasePath));
    const relative = path.relative(realpathSync(__dirname), directory);
    const file = lstatSync(config.databasePath, { throwIfNoEntry: false });
    if ((!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) ||
        (file && (!file.isFile() || file.nlink !== 1))) {
      throw new Error('Production database must be a dedicated file outside the application release');
    }
  }
  const store = createStore({ filename: config.databasePath });
  const app = createApp({ config, store, logger });
  app.locals.mobile.invalidateDemoChallenges();
  const timers = [];
  const running = new Map();

  function run(name, work) {
    if (app.locals.draining || running.has(name)) return;
    const task = Promise.resolve().then(work).catch(() => {
      logger.warn('Background task failed', { task: name });
    }).finally(() => running.delete(name));
    running.set(name, task);
  }

  function schedule(name, interval, work, first = work) {
    run(name, first);
    timers.push(setInterval(() => run(name, work), interval).unref());
  }

  const server = app.listen(config.port, config.host);
  server.on('listening', () => {
    logger.info('CityHealth server listening');
    run('voice agent recovery', () => app.locals.voiceAgent.recover());
    schedule('clinical maintenance', 3000, () => app.locals.scribe.tick(), () => app.locals.scribe.tick({ restart: true }));
    schedule('reminder scheduler', config.reminders.interval, () => app.locals.reminders.tick());
    schedule('WhatsApp maintenance', 3000, () => app.locals.whatsapp.tick());
    schedule('outbound voice maintenance', 2000, () => app.locals.outboundVoice.tick(),
      () => app.locals.outboundVoice.tick({ restart: true }));
    schedule('mobile verification maintenance', 60_000, () => app.locals.mobile.purge());
  });

  async function shutdown() {
    if (app.locals.draining) return;
    app.locals.draining = true;
    for (const timer of timers) clearInterval(timer);
    const deadline = setTimeout(() => {
      logger.warn('Shutdown deadline reached');
      process.exit(1);
    }, 65000).unref();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeIdleConnections();
    });
    await Promise.allSettled(running.values());
    await app.locals.voiceAgent.recover();
    store.close();
    clearTimeout(deadline);
  }

  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    shutdown().catch(() => {
      logger.error('Shutdown failed');
      process.exit(1);
    });
  });
  server.on('error', () => {
    logger.error('CityHealth could not listen');
    store.close();
    process.exitCode = 1;
  });
  return server;
}

if (require.main === module) {
  try { start(loadConfig(process.env)); }
  catch {
    logger.error('CityHealth configuration is invalid. Check the setup in README.md.');
    process.exitCode = 1;
  }
}
