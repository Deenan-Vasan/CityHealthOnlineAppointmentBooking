'use strict';

require('dotenv').config();
const { createApp } = require('./backend/app');
const { createStore } = require('./backend/db/store');
const { loadConfig } = require('./backend/config');

if (require.main === module) {
  try {
    const config = loadConfig(process.env);
    const store = createStore({ filename: config.databasePath });
    createApp({ config, store }).listen(config.port, config.host)
      .on('listening', () => console.info('CityHealth server listening.'))
      .on('error', () => { console.error('CityHealth could not listen.'); process.exitCode = 1; });
  } catch {
    console.error('CityHealth configuration is invalid. Check the setup in README.md.');
    process.exitCode = 1;
  }
}
