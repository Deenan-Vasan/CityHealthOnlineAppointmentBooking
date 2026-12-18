'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { createConnection } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

const nginx = process.env.CITYHEALTH_TEST_NGINX;
const hostname = 'cityhealth.agoraaidemo.in';

async function listen(handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

const close = server => new Promise(resolve => {
  server.close(resolve);
  server.closeAllConnections();
});

test('tools-only Nginx edge keeps its gateway namespace closed and preserves ordinary logs', {
  skip: !nginx && 'Set CITYHEALTH_TEST_NGINX to a local Nginx binary',
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cityhealth-tools-nginx-'));
  const filename = name => join(directory, name);
  const requests = [];
  const endpoint = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, headers: req.headers, body });
    res.writeHead(404, { 'Set-Cookie': 'fixture=true', 'Access-Control-Allow-Origin': '*' }).end();
  });
  t.after(() => close(endpoint));
  const [httpPort, httpsPort] = await Promise.all([listen(), listen()]);
  const cleartext = httpPort.address().port;
  const secure = httpsPort.address().port;
  await Promise.all([close(httpPort), close(httpsPort)]);
  const read = file => readFileSync(join(__dirname, '../docs', file), 'utf8');
  writeFileSync(filename('proxy.inc'), read('pstn-shared-edge/cityhealth-voice-proxy.inc'));
  const tools = read('pstn-tools-edge/cityhealth-tools-https.inc')
    .replaceAll('/etc/nginx/cityhealth-tools-edge/cityhealth-voice-proxy.inc', filename('proxy.inc'))
    .replaceAll(':13004', ':' + endpoint.address().port);
  writeFileSync(filename('nginx.conf'), `
daemon off;
master_process off;
pid ${filename('pid')};
error_log ${filename('errors')} notice;
events { worker_connections 32; }
http {
  log_format main '$request $http_referer $http_user_agent $http_x_forwarded_for';
  access_log ${filename('access.log')} main;
  client_body_temp_path ${filename('body')};
  proxy_temp_path ${filename('proxy')};
  fastcgi_temp_path ${filename('fastcgi')};
  uwsgi_temp_path ${filename('uwsgi')};
  scgi_temp_path ${filename('scgi')};
  ${read('pstn-shared-edge/cityhealth-voice-maps.conf')}
  server {
    listen 127.0.0.1:${cleartext};
    server_name ${hostname};
    ${read('pstn-tools-edge/cityhealth-tools-http.inc')}
    return 301 https://${hostname}$request_uri;
  }
  server {
    listen 127.0.0.1:${secure};
    server_name ${hostname};
    ${tools}
    location / { return 204; }
  }
}
`);
  const args = ['-p', directory, '-e', filename('errors'), '-c', filename('nginx.conf')];
  execFileSync(nginx, ['-t', ...args], { stdio: 'pipe' });
  const worker = spawn(nginx, args, { stdio: 'ignore' });
  const exited = once(worker, 'exit');
  t.after(async () => {
    worker.kill('SIGTERM');
    await exited;
    rmSync(directory, { recursive: true, force: true });
  });

  const request = (port, route, init = {}) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route, method: init.method,
      headers: { Host: hostname, ...init.headers,
        ...(init.body !== undefined && { 'Content-Length': Buffer.byteLength(init.body) }) } }, res => {
      res.resume();
      res.once('end', () => resolve(res));
    });
    req.once('error', reject);
    req.end(init.body);
  });
  for (let retry = 0; ; retry += 1) {
    try { await request(secure, '/dashboard'); break; } catch (error) {
      if (retry >= 30) throw error;
      await delay(30);
    }
  }
  const prefix = '/webhooks/outbound-voice/';
  const credential = '7'.repeat(64);
  const body = '{"canary":"synthetic-tools-body-mark"}';
  const headers = { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json',
    Cookie: 'synthetic-test=true', 'X-Forwarded-For': '10.0.0.1' };
  for (const route of ['/pstn', '/pstn/' + '0'.repeat(64), prefix + 'gateway', prefix + '%64etails']) {
    assert.equal((await request(secure, route, { method: 'POST', headers, body })).statusCode, 404);
  }
  assert.equal((await request(cleartext, prefix + 'details', { method: 'POST', headers, body })).statusCode, 404);
  assert.equal((await request(secure, prefix + 'details')).statusCode, 405);
  assert.equal((await request(cleartext, '/dashboard')).statusCode, 301);
  const raw = createConnection({ host: '127.0.0.1', port: secure });
  raw.setTimeout(1000, () => raw.destroy(new Error('Request timed out')));
  await once(raw, 'connect');
  raw.write('POST ' + prefix + 'details HTTP/1.1\r\nHost: ' + hostname + '\r\nAuthorization: Bearer ' + credential +
    '\r\nHost: ' + hostname + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  let malformed = '';
  for await (const chunk of raw) malformed += chunk;
  assert.match(malformed, /^HTTP\/1\.1 400 /);
  assert.equal(requests.length, 0);
  for (const tool of ['details', 'outcome']) {
    const result = await request(secure, prefix + tool, { method: 'POST', headers, body });
    assert.equal(result.statusCode, 404);
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(result.headers['access-control-allow-origin'], undefined);
  }
  assert.deepEqual(requests.map(entry => entry.path), [prefix + 'details', prefix + 'outcome']);
  for (const entry of requests) {
    assert.equal(entry.headers.authorization, 'Bearer ' + credential);
    assert.equal(entry.body, body);
    assert.equal(entry.headers.cookie, undefined);
    assert.equal(entry.headers['x-forwarded-for'], undefined);
  }
  const access = readFileSync(filename('access.log'), 'utf8');
  assert.match(access, /GET \/dashboard/);
  const logs = access + readFileSync(filename('errors'), 'utf8');
  assert.ok(!logs.includes(credential) && !logs.includes('synthetic-tools-body-mark'));
});
