'use strict';

const path = require('node:path');
const { lstatSync } = require('node:fs');
const { phonePattern } = require('./whatsapp');

const syntheticPhone = /^\+120255501\d{2}$/;
const loopback = new Set(['127.0.0.1', '[::1]', '::1', 'localhost']);

function mobileConfig(env, { host, origins, production, key }) {
  const mode = env.CITYHEALTH_MOBILE_VERIFICATION || 'off';
  if (!['off', 'synthetic', 'demo'].includes(mode)) throw new Error('Unknown mobile verification mode');
  const entries = (env.CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (entries.length && (mode === 'off' || production)) {
    throw new Error('Development notification recipients require synthetic or demo mobile mode');
  }
  if (entries.some(phone => !phonePattern.test(phone) || syntheticPhone.test(phone))) {
    throw new Error('Development notification recipients require real E.164 numbers');
  }
  const recipients = new Set(entries);
  const permitsLive = (phone, synthetic) => mode === 'demo' ? false :
    mode === 'synthetic' ? recipients.has(phone) : !synthetic;
  if (mode === 'off') return { mode, key, permitsLive };
  if (production || !key || !loopback.has(host) ||
      origins.some(origin => !loopback.has(new URL(origin).hostname))) {
    throw new Error('Synthetic mobile verification requires loopback, a contact data key and a non-production environment');
  }
  const outbox = env.CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX;
  if (!outbox || !path.isAbsolute(outbox)) throw new Error('Set an absolute synthetic verification outbox directory');
  const privateDirectory = filename => {
    const directory = lstatSync(filename);
    return directory.isDirectory() && directory.uid === process.getuid() && (directory.mode & 0o777) === 0o700;
  };
  if (!privateDirectory(outbox)) {
    throw new Error('Synthetic verification requires an owner-only outbox directory');
  }
  const parent = path.dirname(path.resolve(outbox));
  const database = path.resolve(env.CITYHEALTH_DATABASE_PATH || '');
  if (database !== path.join(parent, 'synthetic-mobile.sqlite') || !privateDirectory(parent)) {
    throw new Error('Synthetic verification requires synthetic-mobile.sqlite beside the outbox in a private test directory');
  }
  const databaseFile = lstatSync(database, { throwIfNoEntry: false });
  if (databaseFile && (!databaseFile.isFile() || databaseFile.nlink !== 1 || databaseFile.uid !== process.getuid())) {
    throw new Error('Synthetic verification requires a separate, owner-controlled database file');
  }
  return { mode, key, outbox, recipients, permitsLive,
    permitsDemoWhatsApp: mode === 'demo' ? phone => recipients.has(phone) : undefined };
}

module.exports = { mobileConfig, syntheticPhone };
