'use strict';

require('dotenv').config();
const { loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { createApp } = require('../backend/app');

async function main() {
  const [action, bookingId, fingerprint, extra] = process.argv.slice(2);
  const release = ['release', 'release-retry', 'release-reschedule'].includes(action);
  const retry = ['preview-retry', 'release-retry'].includes(action);
  const kind = ['preview-reschedule', 'release-reschedule'].includes(action) ? 'rescheduled' : 'confirmation';
  if (extra || !['preview', 'release', 'preview-retry', 'release-retry', 'preview-reschedule', 'release-reschedule'].includes(action) ||
      !/^CH-[A-F0-9]{18}$/.test(bookingId ?? '') ||
      (release ? !/^[a-f0-9]{64}$/.test(fingerprint ?? '') : fingerprint !== undefined)) {
    throw new Error();
  }
  const config = loadConfig(process.env);
  if (!config.whatsapp.hold || !config.whatsapp.enabled) throw new Error();
  const store = createStore({ filename: config.databasePath });
  try {
    const { whatsapp } = createApp({ config, store }).locals;
    const result = release ? await whatsapp.releaseConfirmation(bookingId, fingerprint, { retry, kind }) :
      await whatsapp.reviewConfirmation(bookingId, { retry, kind });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } finally {
    store.close();
  }
}

main().catch(error => {
  const details = error.status > 0 && error.name === 'Error' && error.message !== 'Vobiz request failed.' ?
    ' ' + error.message : error.status > 0 ? ' HTTP ' + error.status + '.' : '';
  process.stderr.write('Held WhatsApp confirmation could not be processed.' + details + '\n');
  process.exitCode = 1;
});
