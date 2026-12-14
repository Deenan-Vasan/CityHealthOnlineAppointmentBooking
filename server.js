'use strict';

require('dotenv').config();
const { createApp } = require('./backend/app');
const { loadConfig } = require('./backend/config');

if (require.main === module) {
  try {
    const config = loadConfig(process.env);
    createApp({ config }).listen(config.port, config.host)
      .on('listening', () => console.info('CityHealth server listening.'))
      .on('error', () => { console.error('CityHealth could not listen.'); process.exitCode = 1; });
  } catch {
    console.error('CityHealth configuration is invalid. Check the setup in README.md.');
    process.exitCode = 1;
  }
}
