'use strict';

require('dotenv').config();
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const { loadAccounts, loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { halfHour } = require('../backend/db/appointments');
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
      const [patientPassword, doctorPassword] = passwords(2);
      if (patientPassword === doctorPassword) throw new Error('Use different synthetic passwords.');
      const entries = [
        { id: 'synthetic-patient', role: 'patient', displayName: 'Synthetic Patient', password: patientPassword },
        { id: 'synthetic-doctor-general', role: 'doctor', specialty: 'general', displayName: 'Dr. Demo General', password: doctorPassword },
        { id: 'synthetic-doctor-ent', role: 'doctor', specialty: 'ent', displayName: 'Dr. Demo ENT', password: randomBytes(24).toString('hex') },
      ];
      for (const { password, ...entry } of entries) {
        const existing = accounts.byId(entry.id);
        if (!existing) accounts.create({ ...entry, username: entry.id, password: await hashPassword(password) });
        else if (existing.role !== entry.role || existing.username !== entry.id) throw new Error('Conflicting synthetic account.');
      }

      const now = Date.now();
      const today = new Date(now);
      today.setUTCHours(0, 0, 0, 0);
      const times = [];
      for (let offset = 0; offset < 28; offset++) {
        for (const hour of [8, 8.5, 9, 9.5]) {
          const time = today.getTime() + offset * 86400000 + hour * 3600000;
          if (time > now) times.push(time);
        }
      }
      const next = Math.ceil((now + 2 * 60000) / halfHour) * halfHour;
      appointments.addSlots(null, 'synthetic-doctor-general', [...new Set([next, ...times])]);
      appointments.addSlots(null, 'synthetic-doctor-ent', times);
      console.info('Synthetic patient, doctors, and UTC slots are ready.');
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
