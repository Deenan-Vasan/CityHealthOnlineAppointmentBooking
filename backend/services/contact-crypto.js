'use strict';

const { createCipheriv, createDecipheriv, createHmac, randomBytes } = require('node:crypto');

function contactCrypto(key) {
  return {
    digest: (purpose, value) => createHmac('sha256', key).update(purpose + ':' + value).digest('hex'),
    seal(context, value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(context));
      return Buffer.concat([iv, cipher.update(value, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
    },
    open(context, value) {
      const data = Buffer.from(value, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(data.subarray(-16));
      return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString('utf8');
    },
  };
}

module.exports = { contactCrypto };
