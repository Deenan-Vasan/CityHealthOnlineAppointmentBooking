'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { createVoiceProxy } = require('../scripts/pstn-demo-proxy');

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

function request(port, path, method = 'POST', headers = {}, body = '{}') {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { Host: hostname,
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers } }, res => {
      res.resume();
      res.once('end', () => resolve(res));
    });
    req.setTimeout(1000, () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

test('Nginx shared-host callbacks deny aliases and strip ambient credentials without routing to the app', {
  skip: !nginx && 'Set CITYHEALTH_TEST_NGINX to a local Nginx binary',
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cityhealth-nginx-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const gatewaySecret = 'c'.repeat(64);
  const relaySecret = 'd'.repeat(64);
  const scopedToken = 'e'.repeat(64);
  const incoming = [];
  const forwarded = [];
  const transport = async (url, init) => {
    forwarded.push({ url, headers: init.headers });
    return Response.json({ ok: true });
  };

  async function mock(mode) {
    const app = createVoiceProxy({ mode, upstreamPort: 3002, gatewaySecret, relaySecret, transport });
    const server = await listen((req, res) => {
      incoming.push({ mode, headers: req.headers });
      app(req, res);
    });
    t.after(() => close(server));
    return server.address().port;
  }

  const [gateway, tools, cleartextListener, secureListener] = await Promise.all([
    mock('gateway'), mock('tools'), listen(), listen(),
  ]);
  const cleartext = cleartextListener.address().port;
  const secure = secureListener.address().port;
  await Promise.all([close(cleartextListener), close(secureListener)]);
  const read = name => readFileSync(join(__dirname, '../docs/pstn-shared-edge', name), 'utf8');
  const stub = name => join(directory, name);
  writeFileSync(stub('proxy.inc'), read('cityhealth-voice-proxy.inc'));
  const routes = read('cityhealth-voice-https.inc')
    .replaceAll('/etc/nginx/cityhealth-voice/cityhealth-voice-proxy.inc', stub('proxy.inc'))
    .replaceAll(':13003', ':' + gateway).replaceAll(':13004', ':' + tools);
  writeFileSync(stub('nginx.conf'), `
daemon off;
master_process off;
pid ${stub('pid')};
error_log ${stub('errors')} info;
events { worker_connections 32; }
http {
  access_log ${stub('access.log')};
  client_body_temp_path ${stub('body')};
  proxy_temp_path ${stub('proxy')};
  fastcgi_temp_path ${stub('fastcgi')};
  uwsgi_temp_path ${stub('uwsgi')};
  scgi_temp_path ${stub('scgi')};
  ${read('cityhealth-voice-maps.conf')}
  server {
    listen 127.0.0.1:${cleartext};
    server_name ${hostname};
    ${read('cityhealth-voice-http.inc')}
    return 301 https://${hostname}$request_uri;
  }
  server {
    listen 127.0.0.1:${secure};
    server_name ${hostname};
    ${routes}
    location / { add_header X-Test-Route application always; return 204; }
  }
}
`);
  const args = ['-p', directory, '-e', stub('errors'), '-c', stub('nginx.conf')];
  execFileSync(nginx, ['-t', ...args], { stdio: 'pipe' });
  const process = spawn(nginx, args, { stdio: 'ignore' });
  const exited = once(process, 'exit');
  t.after(async () => {
    process.kill('SIGTERM');
    await exited;
  });
  for (let retries = 0; retries < 30; retries += 1) {
    try { await request(secure, '/dashboard', 'GET', {}, ''); break; } catch (error) {
      if (retries === 29) throw error;
      await delay(30);
    }
  }
  const prefix = '/webhooks/outbound-voice/';
  const path = '/pstn/' + gatewaySecret;
  const cases = [
    [cleartext, '/dashboard', 'GET', 301],
    [cleartext, path, 'GET', 404],
    [cleartext, prefix + 'details', 'POST', 404],
    [secure, path, 'GET', 405],
    [secure, '/PSTN/' + gatewaySecret, 'POST', 404],
    [secure, '/pstn/../dashboard', 'POST', 404],
    [secure, '/pstn', 'POST', 404],
    [secure, path + '?query', 'POST', 404],
    [secure, prefix + '%64etails', 'POST', 404],
    [secure, prefix + 'gateway', 'POST', 404],
    [secure, prefix + 'details', 'OPTIONS', 405],
    [secure, prefix + 'details', 'POST', 403, { 'Sec-Fetch-Site': 'same-origin' }],
    [secure, '/pstn/' + '0'.repeat(64), 'POST', 404],
    [secure, prefix + 'outcome', 'POST', 403],
  ];
  for (const [port, route, method, status, headers] of cases) {
    const result = await request(port, route, method, headers);
    assert.equal(result.statusCode, status);
    assert.equal(result.headers['x-test-route'], undefined);
    if (status !== 301) assert.equal(result.headers.location, undefined);
  }
  assert.equal(forwarded.length, 0);
  const ambient = { Authorization: 'Bearer ' + scopedToken, Cookie: 'ambient=fixture',
    Referer: 'https://fixture.invalid', 'X-CityHealth-Demo-Relay': '0', 'X-Forwarded-For': 'unknown' };
  const event = { event: 'call_ringing', direction: 'outbound', appid: 'a'.repeat(32),
    channel: 'cityhealth-reminder-' + 'c'.repeat(32), uid: '1', callid: '',
    timestamp: 100, from: '+12025550124', to: '+12025550255' };
  const valid = await request(secure, path, 'POST', ambient, JSON.stringify(event));
  assert.equal(valid.statusCode, 200);
  assert.equal(valid.headers['cache-control'], 'no-store');
  assert.equal(valid.headers['referrer-policy'], 'no-referrer');
  assert.equal(incoming.at(-1).mode, 'gateway');
  assert.equal(incoming.at(-1).headers.authorization, undefined);
  assert.equal(forwarded.at(-1).headers.Authorization, 'Bearer ' + relaySecret);
  for (const route of ['details', 'outcome']) {
    assert.equal((await request(secure, prefix + route, 'POST', ambient)).statusCode, 200);
    assert.equal(incoming.at(-1).mode, 'tools');
    assert.equal(incoming.at(-1).headers.authorization, 'Bearer ' + scopedToken);
    assert.equal(forwarded.at(-1).headers.Authorization, 'Bearer ' + scopedToken);
  }
  for (const { headers } of incoming) {
    for (const name of ['cookie', 'referer', 'x-cityhealth-demo-relay', 'x-forwarded-for']) assert.equal(headers[name], undefined);
  }
  assert.equal((await request(secure, '/dashboard', 'GET', {}, '')).headers['x-test-route'], 'application');
  for (const name of ['errors', 'access.log']) {
    const log = readFileSync(stub(name), 'utf8');
    assert.ok(!log.includes(gatewaySecret) && !log.includes(scopedToken));
  }
});
