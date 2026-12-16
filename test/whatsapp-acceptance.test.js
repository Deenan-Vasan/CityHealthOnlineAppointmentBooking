'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { fixture } = require('../scripts/phase6-fixture');
const { createWebhookProxy } = require('../scripts/whatsapp-webhook-proxy');
const { loadConfig } = require('../backend/config');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return server.address().port;
}

test('webhook proxy forwards only a signed POST with the original body and drops ambient credentials', async t => {
  const bytes = Buffer.from('{ "payload": "é", "number": 1 }\n');
  const signature = 'a'.repeat(64);
  const observed = [];
  const upstreamPort = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    observed.push({ headers: req.headers, bytes: Buffer.concat(chunks) });
    res.end('upstream details');
  }));
  const port = await listen(t, createWebhookProxy(upstreamPort));
  const base = 'http://127.0.0.1:' + port;
  const headers = { 'Content-Type': 'application/json', 'X-Webhook-Signature': signature, 'X-Webhook-Event': 'message.status' };
  const send = (route, options = {}) => fetch(base + route, { method: 'POST', headers, body: bytes, ...options });
  for (const route of ['/', '/dashboard', '/.env', '/backend/app.js', '/data/cityhealth.sqlite',
    '/.env.whatsapp-template-review.json', '/admin/reminders', '/api/auth/register/start', '/api/auth/recovery/start',
    '/api/health', '/webhooks/outbound-voice/gateway', '/webhooks/whatsapp?debug=1']) {
    assert.equal((await send(route)).status, 404);
  }
  assert.equal((await fetch(base + '/webhooks/whatsapp')).status, 405);
  assert.equal((await send('/webhooks/whatsapp', { headers: { 'Content-Type':'application/json' } })).status, 401);
  assert.equal((await send('/webhooks/whatsapp', { body: 'a'.repeat(65537) })).status, 413);
  const response = await send('/webhooks/whatsapp', { headers: { ...headers, 'X-Forwarded-For': '192.0.2.3',
    Cookie: 'private', Authorization: 'Bearer private' } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0].bytes, bytes);
  assert.equal(observed[0].headers['x-webhook-signature'], signature);
  assert.equal(observed[0].headers['x-webhook-event'], 'message.status');
  for (const name of ['x-forwarded-for','authorization','cookie']) assert.equal(observed[0].headers[name], undefined);
});

test('held WhatsApp previews a verified committed booking and releases it at most once', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-held-whatsapp-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outbox = path.join(directory, 'codes');
  fs.mkdirSync(outbox, { mode: 0o700 });
  const filename = path.join(directory, 'synthetic-mobile.sqlite');
  const recipient = '+12025550255';
  const env = { CITYHEALTH_DATABASE_PATH: filename, CITYHEALTH_MOBILE_VERIFICATION: 'synthetic',
    CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX: outbox, CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: recipient,
    CITYHEALTH_DEV_WHATSAPP_HOLD: 'true', CITYHEALTH_SCRIBE_ENABLED: 'false' };
  const definition = { body: 'Hi {{1}}. Booking {{2}} with {{3}} on {{4}} at {{5}}. {{6}}.',
    parameters: ['patientName','bookingId','doctorName','appointmentDate','appointmentTime','consultationType'] };
  const f = await fixture(t, { filename, starts: Math.ceil(Date.now() / 1800000) * 1800000 + 3600000,
    extraTemplates: { cityhealth_appointment_confirmation: definition }, env });
  assert.throws(() => loadConfig({ ...env, CITYHEALTH_MOBILE_VERIFICATION: 'off' }));
  const policy = await f.request('/auth/mobile', null);
  const password = 'Synthetic acceptance test password';
  const { challengeId } = await f.request('/auth/register/start', null, { name:'Held Fixture', mobile: recipient,
    password, confirmPassword: password, terms:true, termsVersion:policy.termsVersion,
    whatsapp:true, whatsappPolicy:policy.whatsappPolicy }, 202);
  const codeFile = path.join(outbox, challengeId);
  for (let attempt = 0; attempt < 30 && !fs.existsSync(codeFile); attempt++) await delay(10);
  const code = fs.readFileSync(codeFile, 'utf8');
  await f.request('/auth/register/verify', null, { challengeId, code }, 201);
  const cookie = await f.request('/auth/login', null, { username:recipient, password });
  const { code: challenge } = await f.request('/patients/me/whatsapp/verification', cookie, {});
  await f.webhook({ message: { from: '12025550256', id: 'wamid.wrong', type: 'text', text: { body: challenge } } });
  assert.equal((await f.request('/patients/me/notification-readiness', cookie)).whatsappVerified, false);
  await f.webhook({ message: { from: recipient.slice(1), id: 'wamid.correct', type: 'text', text: { body: challenge } } });
  assert.equal((await f.request('/patients/me/notification-readiness', cookie)).whatsappVerified, true);
  const at = f.appointment.startsAt + 1800000;
  f.store.appointments.addSlots(null, f.actors.doctor, [at]);
  const [slot] = f.store.appointments.available(f.actors.doctor, at, at + 1);
  const { appointment } = await f.request('/appointments', cookie, { slotId: slot.id }, 201);
  await f.wa.tick();
  assert.equal(f.eventFor(appointment.id, 'confirmation').state, 'queued');
  assert.equal(f.sends.length, 0);
  const preview = await f.wa.reviewConfirmation(appointment.id);
  assert.equal(preview.recipient, '•••• 0255');
  assert.match(preview.message, new RegExp(appointment.id));
  assert.doesNotMatch(JSON.stringify(preview), /12025550255/);
  await assert.rejects(f.wa.releaseConfirmation(appointment.id,'0'.repeat(64)), /changed/);
  assert.equal(f.sends.length, 0);
  const results = await Promise.allSettled([
    f.wa.releaseConfirmation(appointment.id, preview.fingerprint), f.wa.releaseConfirmation(appointment.id, preview.fingerprint),
  ]);
  assert.equal(results.filter(result => result.status==='fulfilled').length, 1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.eventFor(appointment.id,'confirmation').state, 'accepted');
  assert.equal(f.eventFor(f.appointment.id,'confirmation').state, 'queued');
  const signedReceipt = await f.webhook({ status: { recipient_id: recipient.slice(1), status:'delivered' } });
  assert.equal(signedReceipt, 200);
  assert.equal(f.eventFor(appointment.id,'confirmation').state, 'delivered');
});
