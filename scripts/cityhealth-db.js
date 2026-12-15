'use strict';

require('dotenv').config();
const fs = require('node:fs');
const { seedSynthetic } = require('./seed-synthetic');
const { loadAccounts, loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { hashPassword } = require('../backend/services/auth');
const { validName, validAccount, validPassword } = require('../backend/routes/accounts');

function passwords(expected) {
  if (process.stdin.isTTY) throw new Error('Use non-echoing standard input for passwords.');
  const values = fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '').split(/\r?\n/);
  if (values.length !== expected || values.some(value => !validPassword(value))) {
    throw new Error('Each password must have 16–256 characters.');
  }
  return values;
}

async function main() {
  const [command, username, displayName] = process.argv.slice(2);
  const { databasePath } = loadConfig(process.env);
  const store = createStore({ filename: databasePath });
  try {
    const { accounts, appointments } = store;
    if (command === 'migrate') {
      console.info('CityHealth database is current.');
    } else if (command === 'bootstrap-admin') {
      if (!validAccount(username) || !validName(displayName)) throw new Error('Provide a username and display name.');
      const [password] = passwords(1);
      const hashed = await hashPassword(password);
      accounts.bootstrapAdministrator({ username, displayName: displayName.trim(), password: hashed });
      console.info('Administrator provisioned.');
    } else if (command === 'import-development') {
      if (process.env.NODE_ENV === 'production') throw new Error('Development imports are disabled in production.');
      const source = loadAccounts(process.env.CITYHEALTH_ACCOUNTS_JSON);
      if (!source.size) throw new Error('No development accounts supplied.');
      accounts.importAccounts(source);
      console.info('Development accounts imported. Existing accounts were preserved.');
    } else if (command === 'seed') {
      if (process.env.NODE_ENV === 'production') throw new Error('Synthetic seeding is disabled in production.');
      const needsPasswords = !accounts.byId('synthetic-patient') || !accounts.byId('synthetic-doctor-general');
      const input = needsPasswords ? passwords(2) : [];
      const { credentialsPath, doctorCount } = await seedSynthetic(store, databasePath, input);
      console.info('Synthetic accounts and 28-day UTC availability ready for ' + doctorCount + ' active doctors.');
      if (credentialsPath) console.info('New doctor sign-ins saved to ' + credentialsPath);
    } else {
      throw new Error('Use migrate, bootstrap-admin, import-development, or seed.');
    }
  } finally {
    store.close();
  }
}

main().catch(() => {
  console.error('Database command failed. Check the command, input, and local database configuration.');
  process.exitCode = 1;
});
