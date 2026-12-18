'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const { createHash, randomBytes } = require('node:crypto');
const tls = require('node:tls');

const hostname = 'cityhealth.agoraaidemo.in';
const prefix = '/webhooks/outbound-voice/';
const marker = process.env.CITYHEALTH_TOOLS_CANARY_MARKER;

function request(client, route, method, headers, body) {
  return new Promise((resolve, reject) => {
    const req = client.request({ hostname, path: route, method, headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
      ...headers,
    } }, res => {
      res.resume();
      res.once('end', () => resolve(res));
      res.once('error', reject);
    });
    req.setTimeout(5000, () => req.destroy(new Error('Timeout')));
    req.once('error', reject);
    req.end(body);
  });
}

function duplicateHost(token) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: hostname, port: 443, servername: hostname, ALPNProtocols: ['http/1.1'] }, () => {
      socket.write('POST ' + prefix + 'details HTTP/1.1\r\nHost: ' + hostname +
        '\r\nAuthorization: Bearer ' + token + '\r\nHost: ' + hostname + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    });
    let response = '';
    socket.on('data', chunk => {
      response += chunk;
      if (response.length > 16384) socket.destroy(new Error('Response too large'));
    });
    socket.setTimeout(5000, () => socket.destroy(new Error('Timeout')));
    socket.once('error', reject);
    socket.once('end', () => resolve(Number(/^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1])));
  });
}

async function main() {
  // Use independent, deliberately invalid bearer material derived from the public scan marker.
  // The non-hex prefix is injected only in the malformed authorization case.
  assert.ok(/^cityhealth-tools-[a-f0-9]{24}$/.test(marker || ''));
  const token = createHash('sha256').update(marker).digest('hex');
  const body = JSON.stringify({ channel: 'cityhealth-reminder-' + randomBytes(16).toString('hex'), requestId: marker });
  const checks = [
    [http, 'Cleartext details', prefix + 'details', 'POST', {}, body, 404],
    [https, 'Gateway namespace closed', '/pstn/', 'POST', {}, body, 404],
    [https, 'Gateway relay route closed', prefix + 'gateway', 'POST', {}, body, 404],
    [https, 'Encoded tool alias', prefix + '%64etails', 'POST', {}, body, 404],
    [https, 'Unsupported method', prefix + 'details', 'GET', {}, undefined, 405],
    [https, 'Browser-marked POST', prefix + 'details', 'POST', { Origin: 'https://' + hostname }, body, 403],
    [https, 'Missing bearer', prefix + 'outcome', 'POST', {}, body, 403],
    [https, 'Malformed bearer', prefix + 'details', 'POST', { Authorization: 'Bearer invalid-' + marker }, body, 403],
    [https, 'Unknown scoped bearer via backend', prefix + 'details', 'POST', { Authorization: 'Bearer ' + token }, body, 404],
    [https, 'Unknown scoped bearer via backend outcome', prefix + 'outcome', 'POST', { Authorization: 'Bearer ' + token }, body, 404],
    [https, 'Malformed body via proxy', prefix + 'outcome', 'POST', { Authorization: 'Bearer ' + token }, '{"canary":"' + marker, 400],
  ];
  for (const [client, label, route, method, headers, raw, expected] of checks) {
    const result = await request(client, route, method, headers, raw);
    console.log(label + ' HTTP ' + result.statusCode);
    assert.equal(result.statusCode, expected);
    assert.ok(!result.headers.location && !result.headers['set-cookie'] && !result.headers['access-control-allow-origin']);
  }
  const status = await duplicateHost(token);
  console.log('Malformed duplicate Host HTTP ' + (Number.isNaN(status) ? 'no status' : status));
  assert.equal(status, 400);
}

main().catch(() => {
  console.error('Engine tools canary failed. Request values withheld.');
  process.exitCode = 1;
});
