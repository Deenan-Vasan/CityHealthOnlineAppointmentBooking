'use strict';

const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const { dirname, join } = require('node:path');
const { halfHour } = require('../backend/db/appointments');
const { hashPassword } = require('../backend/services/auth');

const day = 24 * 60 * 60 * 1000;

async function seedSynthetic({ accounts, appointments }, databasePath, [patientPassword, generalPassword], clock = Date.now) {
  if (patientPassword && patientPassword === generalPassword) throw new Error('Use different synthetic passwords.');
  const entries = [
    { id: 'synthetic-patient', role: 'patient', displayName: 'Synthetic Patient', suppliedPassword: patientPassword },
    { id: 'synthetic-doctor-general', role: 'doctor', specialty: 'general', displayName: 'Dr. Demo General',
      suppliedPassword: generalPassword },
  ];
  for (const { id, name } of appointments.specialties()) {
    for (const number of [1, 2]) {
      entries.push({ id: 'synthetic-doctor-' + id + '-' + number, role: 'doctor', specialty: id,
        displayName: 'Synthetic ' + name + ' ' + number, generate: true });
    }
  }
  if (accounts.byId('synthetic-doctor-ent')) entries.push({
    id: 'synthetic-doctor-ent', role: 'doctor', specialty: 'ent', displayName: 'Dr. Demo ENT',
  });
  const credentials = new Map();
  for (const entry of entries) {
    entry.username = entry.id;
    if (accounts.byId(entry.id)) continue;
    const password = entry.generate ? randomBytes(24).toString('base64url') : entry.suppliedPassword;
    if (password) entry.password = await hashPassword(password);
    if (entry.generate) credentials.set(entry.id, password);
  }

  let directory;
  let credentialsPath;
  try {
    accounts.seedSynthetic(entries, missing => {
      const provisioned = missing.filter(entry => credentials.has(entry.id)).map(entry => ({
        username: entry.username, specialty: entry.specialty, password: credentials.get(entry.id),
      }));
      if (!provisioned.length) return;
      directory = fs.mkdtempSync(join(dirname(databasePath), 'cityhealth-doctor-credentials-'));
      credentialsPath = join(directory, 'credentials-cityhealth-doctors.json');
      fs.writeFileSync(credentialsPath, JSON.stringify(provisioned, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    });
  } catch (error) {
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  const now = clock();
  const midnight = new Date(now).setUTCHours(0, 0, 0, 0);
  const times = new Set([Math.ceil((now + 2 * 60000) / halfHour) * halfHour]);
  for (let offset = 0; offset <= 28; offset++) {
    for (const hour of [8, 8.5, 9, 9.5]) {
      const time = midnight + offset * day + hour * 2 * halfHour;
      if (time > now && time <= now + 28 * day) times.add(time);
    }
  }
  const activeDoctors = entries.filter(entry => entry.role === 'doctor' && appointments.doctor(entry.id));
  const slots = [...times];
  for (const { id } of activeDoctors) appointments.addSlots(null, id, slots);
  return { credentialsPath, doctorCount: activeDoctors.length };
}

module.exports = { seedSynthetic };
