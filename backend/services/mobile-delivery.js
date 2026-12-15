'use strict';

const { writeFile, rm } = require('node:fs/promises');

const syntheticPhone = /^\+120255501\d{2}$/;

function mobileDelivery(config) {
  if (config.mode !== 'synthetic') return null;
  return {
    accepts: phone => syntheticPhone.test(phone),
    send: ({ id, code }) => writeFile(config.outbox + '/' + id, code, { mode: 0o600, flag: 'wx' }),
    discard: id => rm(config.outbox + '/' + id, { force: true }),
  };
}

module.exports = { mobileDelivery, syntheticPhone };
