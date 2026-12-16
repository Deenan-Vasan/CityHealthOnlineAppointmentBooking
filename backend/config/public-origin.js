'use strict';

const { isIP } = require('node:net');

function isPublicHttpsOrigin(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const host = url.hostname;
    return url.origin === value && url.protocol === 'https:' && !url.port &&
      !isIP(host) && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) &&
      !/(?:^|\.)(?:localhost|local|internal|test|invalid|example|example\.(?:com|net|org)|ngrok\.io|ngrok-free\.(?:app|dev)|trycloudflare\.com)$/.test(host);
  } catch {
    return false;
  }
}

module.exports = { isPublicHttpsOrigin };
