'use strict';

require('dotenv').config();
const { loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { createApp } = require('../backend/app');

async function main() {
  const [action, bookingId, fingerprint, extra] = process.argv.slice(2);
  if (extra || !['preview', 'release'].includes(action) || !/^CH-[A-F0-9]{18}$/.test(bookingId ?? '') ||
      (action === 'release' ? !/^[a-f0-9]{64}$/.test(fingerprint ?? '') : fingerprint !== undefined)) {
    throw new Error();
  }
  const config = loadConfig(process.env);
  if (!config.whatsapp.hold || !config.whatsapp.enabled) throw new Error();
  const store = createStore({ filename: config.databasePath });
  try {
    const { whatsapp } = createApp({ config, store }).locals;
    const result = action === 'preview' ? await whatsapp.reviewConfirmation(bookingId) :
      await whatsapp.releaseConfirmation(bookingId, fingerprint);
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
