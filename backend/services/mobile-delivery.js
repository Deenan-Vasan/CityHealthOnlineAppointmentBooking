'use strict';

const { link, writeFile, rm } = require('node:fs/promises');

const { syntheticPhone } = require('../config/mobile');

function mobileDelivery(config) {
  if (config.mode !== 'synthetic') return null;
  return {
    accepts: phone => syntheticPhone.test(phone) || config.recipients?.has(phone),
    async send({ id, code }) {
      const file = config.outbox + '/' + id;
      const temporary = file + '.pending';
      await writeFile(temporary, code, { mode: 0o600, flag: 'wx' });
      try { await link(temporary, file); }
      finally { await rm(temporary, { force: true }); }
    },
    discard: id => rm(config.outbox + '/' + id, { force: true }),
  };
}

module.exports = { mobileDelivery };
