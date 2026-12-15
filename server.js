'use strict';

require('dotenv').config();
const { createApp } = require('./backend/app');
const { createStore } = require('./backend/db/store');
const { loadConfig } = require('./backend/config');

if (require.main === module) {
  try {
    const config = loadConfig(process.env);
    const store = createStore({ filename: config.databasePath });
    const app = createApp({ config, store });
    function reconcile(options) {
      Promise.resolve().then(() => app.locals.scribe.tick(options)).catch(() => {
        console.warn('CityHealth clinical maintenance will be retried.');
      });
    }
    function notify() {
      app.locals.whatsapp.tick().catch(() => console.warn('CityHealth notification maintenance will be retried.'));
    }
    function reminderCalls(options) {
      app.locals.outboundVoice.tick(options).catch(() => console.warn('CityHealth outbound call maintenance will be retried.'));
    }
    function scheduleReminders() {
      try { app.locals.reminders.tick(); }
      catch { console.warn('CityHealth reminder scheduler will be retried.'); }
    }
    const server = app.listen(config.port, config.host)
      .on('listening', () => {
        console.info('CityHealth server listening.');
        app.locals.voiceAgent.recover();
        reconcile({ restart: true });
        scheduleReminders();
        notify();
        reminderCalls({ restart: true });
      })
      .on('error', () => { console.error('CityHealth could not listen.'); process.exitCode = 1; });
    const maintenance = setInterval(reconcile, 3000).unref();
    const notifications = setInterval(notify, 3000).unref();
    const calls = setInterval(reminderCalls, 2000).unref();
    const mobileMaintenance = setInterval(() => {
      try { app.locals.mobile.purge(); }
      catch { console.warn('CityHealth mobile verification maintenance will be retried.'); }
    }, 60_000).unref();
    const scheduler = setInterval(scheduleReminders, config.reminders.interval).unref();
    server.on('close', () => {
      clearInterval(maintenance);
      clearInterval(notifications);
      clearInterval(calls);
      clearInterval(scheduler);
      clearInterval(mobileMaintenance);
    });
  } catch {
    console.error('CityHealth configuration is invalid. Check the setup in README.md.');
    process.exitCode = 1;
  }
}
