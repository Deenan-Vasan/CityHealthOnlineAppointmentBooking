'use strict';

const assert = require('node:assert/strict');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { parse } = require('dotenv');
const { loadConfig } = require('../backend/config');

const hostname = 'cityhealth.agoraaidemo.in';
const origin = 'https://' + hostname;
const tools = '/webhooks/outbound-voice/';

function disabled(config, env) {
  return config.port === 3002 && config.mobile.mode === 'demo' && !config.production &&
    !config.outboundVoice.enabled && config.outboundVoice.dryRun &&
    env.CITYHEALTH_OUTBOUND_VOICE_LIVE_AUTHORIZED !== 'true' && !config.outboundVoice.demoWindow &&
    !config.reminders.enabled && !config.scribe.enabled && !config.whatsapp.demoTransactionWindow &&
    config.whatsapp.dryRun && (!config.whatsapp.enabled || config.whatsapp.hold);
}

function staging(directory) {
  const file = path.join(directory, '.env');
  const stat = fs.lstatSync(file);
  assert.ok(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o600);
  const raw = fs.readFileSync(file, 'utf8');
  const env = parse(raw);
  const config = loadConfig(env);
  assert.ok(disabled(config, env));
  const secret = env.CITYHEALTH_DEV_PSTN_GATEWAY_PATH_SECRET;
  const updates = {
    CITYHEALTH_DEV_PSTN_SAME_ORIGIN: 'true',
    CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN: origin,
    CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL: origin + '/pstn/' + secret,
  };
  let next = raw;
  for (const [key, value] of Object.entries(updates)) {
    const line = key + '=' + value;
    const pattern = new RegExp('^' + key + '=.*$', 'm');
    next = pattern.test(next) ? next.replace(pattern, () => line) : next.trimEnd() + '\n' + line + '\n';
  }
  const nextEnv = parse(next);
  assert.ok(isDeepStrictEqual(nextEnv, { ...env, ...updates }));
  assert.ok(disabled(loadConfig(nextEnv), nextEnv));
  return { file, raw, next, secret, config };
}

function request(client, route, method, headers, data) {
  const body = data && JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const req = client.request({ hostname, path: route, method, headers: {
      ...(body && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }), ...headers,
    } }, res => {
      res.resume();
      res.once('end', () => resolve(res));
    });
    req.setTimeout(5000, () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

async function check(mode, settings) {
  const pathCanary = '/pstn/' + 'a'.repeat(64);
  const canaryToken = 'b'.repeat(64);
  const makeEvent = () => ({
    event: 'call_ringing', direction: 'outbound', appid: settings.config.agora.appId,
    channel: 'cityhealth-reminder-' + randomBytes(16).toString('hex'), uid: '1', callid: '',
    timestamp: Math.floor(Date.now() / 1000), from: '+12025550124', to: '+12025550255',
  });
  const run = async (label, client, route, expected, { method = 'POST', headers = {}, body = {}, noRedirect = true } = {}) => {
    const result = await request(client, route, method, headers, body);
    console.log(label + ' HTTP ' + result.statusCode);
    assert.equal(result.statusCode, expected);
    if (noRedirect) assert.ok(!result.headers.location && !result.headers['set-cookie'] &&
      !result.headers['access-control-allow-origin']);
  };
  assert.ok(!timingSafeEqual(Buffer.from(pathCanary.slice(6)), Buffer.from(settings.secret)));
  await run('HTTP gateway is not redirected', http, pathCanary, 404);
  await run('HTTP tools are not redirected', http, tools + 'details', 404);
  await run('HTTPS wrong gateway path credential', https, pathCanary, 404);
  await run('HTTPS gateway wrong method', https, pathCanary, 405, { method: 'GET', body: null });
  await run('HTTPS reserved namespace without trailing slash', https, '/pstn', 404);
  await run('HTTPS raw callback traversal rejected', https, '/pstn/../dashboard', 404);
  await run('HTTPS encoded tool alias rejected', https, tools + '%64etails', 404);
  await run('HTTPS query rejected', https, tools + 'outcome?test=voice-edge', 404);
  await run('HTTPS private gateway route rejected', https, tools + 'gateway', 404);
  await run('HTTPS browser-marked callback rejected', https, tools + 'details', 403,
    { headers: { Origin: origin, Cookie: 'voice-edge-canary=1', 'Sec-Fetch-Site': 'same-origin' } });
  await run('HTTPS details missing bearer', https, tools + 'details', 403);
  await run('HTTPS outcome malformed bearer', https, tools + 'outcome', 403, { headers: { Authorization: 'Bearer malformed' } });
  await run('HTTPS bogus scoped bearer', https, tools + 'details', 404, { headers: { Authorization: 'Bearer ' + canaryToken } });

  if (mode !== 'canary') {
    const gateway = '/pstn/' + settings.secret;
    await run('HTTPS gateway credential accepted and malformed body rejected', https, gateway, 400);
    await run('HTTPS gateway unknown attempt rejected', https, gateway, 404, {
      headers: { Authorization: 'Bearer ' + canaryToken, 'X-CityHealth-Demo-Relay': '0' }, body: makeEvent(),
    });
  }
}

async function main() {
  const [mode, directory] = process.argv.slice(2);
  assert.ok(['stage', 'canary', 'verify', 'install'].includes(mode) && directory && path.isAbsolute(directory));
  const settings = staging(directory);
  if (mode === 'stage') {
    console.log('Shared callback configuration validates with delivery disabled. Environment unchanged.');
    return;
  }
  await check(mode, settings);
  if (mode !== 'install' || settings.raw === settings.next) return;
  assert.ok(fs.readFileSync(settings.file, 'utf8') === settings.raw);
  const backup = fs.mkdtempSync(path.join(directory, 'voice-edge-env-backup.'));
  fs.writeFileSync(path.join(backup, '.env'), settings.raw, { mode: 0o600, flag: 'wx' });
  const pending = path.join(backup, 'next');
  fs.writeFileSync(pending, settings.next, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(pending, settings.file); } finally { fs.rmSync(pending, { force: true }); }
  console.log('Shared callback configuration installed. Owner-only backup: ' + backup);
}

main().catch(() => {
  console.error('Shared callback check or configuration failed. No request credentials are shown.');
  process.exitCode = 1;
});
