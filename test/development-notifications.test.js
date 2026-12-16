'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { voiceFixture } = require('../scripts/phase7-fixture');
const { phone, registry } = require('../scripts/phase6-fixture');
const { loadConfig } = require('../backend/config');
const { templateReport } = require('../backend/services/vobiz');

const recipient = '+12025550255';
const secret = 'Development notification fixture password';

test('development recipients require isolated mock mode and cannot name fictional numbers', () => {
  assert.throws(() => loadConfig({ CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: recipient }), /require synthetic/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://cityhealth-fixtures.com',
    CITYHEALTH_MOBILE_VERIFICATION: 'synthetic', CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: recipient }), /require synthetic/);
  assert.throws(() => loadConfig({ CITYHEALTH_MOBILE_VERIFICATION: 'synthetic',
    CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: phone }), /real E.164/);
});

test('only authorized development recipients can reach mocked WhatsApp or PSTN transport', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-development-delivery-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outbox = path.join(directory, 'codes');
  fs.mkdirSync(outbox, { mode: 0o700 });
  const filename = path.join(directory, 'synthetic-mobile.sqlite');
  const env = { CITYHEALTH_MOBILE_VERIFICATION: 'synthetic', CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX: outbox,
    CITYHEALTH_DATABASE_PATH: filename, CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: recipient,
    CITYHEALTH_WHATSAPP_DATA_KEY: 'd'.repeat(64), CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS: recipient };
  const f = await voiceFixture(t, { filename, env, liveMock: true, leadMs: 3 * 3600000,
    starts: Math.ceil(Date.now() / 86400000) * 86400000 + 16 * 3600000 });
  const { termsVersion, whatsappPolicy, voicePolicy } = await f.request('/auth/mobile', null);
  const registration = { name: 'Synthetic Delivery Patient', mobile: recipient, password: secret, confirmPassword: secret,
    terms: true, termsVersion, whatsapp: true, voice: true, whatsappPolicy, voicePolicy };
  await f.request('/auth/register/start', null, { ...registration, mobile: '+12025550256' }, 400);
  const { challengeId } = await f.request('/auth/register/start', null, registration, 202);
  for (let attempt = 0; attempt < 30 && !fs.existsSync(path.join(outbox, challengeId)); attempt++) await delay(10);
  assert.match(execFileSync(process.execPath, ['scripts/read-mock-otp.js', challengeId], {
    env: { ...process.env, ...env, CITYHEALTH_WHATSAPP_ENABLED: 'false', CITYHEALTH_OUTBOUND_VOICE_ENABLED: 'false' },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }), /^\d{6}\n$/);
  const code = fs.readFileSync(path.join(outbox, challengeId), 'utf8');
  await f.request('/auth/register/verify', null, { challengeId, code }, 201);
  const cookie = await f.request('/auth/login', null, { username: recipient, password: secret });
  const proof = await f.request('/patients/me/notification-readiness', cookie);
  assert.equal(proof.mockMobileVerification, true);
  assert.equal(proof.whatsappVerified, false);
  assert.equal(proof.voiceConsent, true);
  const { code: whatsappCode } = await f.request('/patients/me/whatsapp/verification', cookie, {});
  await f.webhook({ message: { from: '12025550256', id: 'wamid.wrong-development', type: 'text', text: { body: whatsappCode } } });
  assert.equal((await f.request('/patients/me/notification-readiness', cookie)).whatsappVerified, false);
  await f.webhook({ message: { from: recipient.slice(1), id: 'wamid.authorized-development', type: 'text', text: { body: whatsappCode } } });
  assert.equal((await f.request('/patients/me/notification-readiness', cookie)).whatsappVerified, true);

  await f.verify();
  await f.accept(409);
  const blocked = await f.newBooking();

  async function book(minutes) {
    const at = f.appointment.startsAt + minutes * 60_000;
    f.store.appointments.addSlots(null, f.actors.doctor, [at]);
    const [slot] = f.store.appointments.available(f.actors.doctor, at, at + 1);
    return (await f.request('/appointments', cookie, { slotId: slot.id }, 201)).appointment;
  }
  const authorized = await book(60);
  await f.wa.tick();
  assert.equal(f.eventFor(blocked.id, 'confirmation').state, 'skipped');
  assert.equal(f.eventFor(authorized.id, 'confirmation').state, 'accepted');
  assert.deepEqual(f.sends.map(item => item.to), [recipient]);

  await f.request('/patients/me/reminders/time-zone', cookie, { timeZone: 'Europe/Paris' });
  const preview = await f.preview(200, 'administrator', authorized.id);
  const call = await f.request('/admin/voice-reminders', f.cookies.administrator, {
    bookingId: authorized.id, confirmation: preview.confirmation, confirmed: true,
  }, 202);
  await f.voice.tick();
  assert.deepEqual(f.calls.filter(call => call.body?.action === 'outbound').map(call => call.body.to), [recipient]);
  await f.gateway(call.id, 'agora_bridge_start', { to: recipient });
  assert.equal((await f.tool(call.id, 'details')).verified, false);
  await f.request('/patients/me/voice-reminders/' + call.id + '/verify', cookie, {});
  assert.equal((await f.tool(call.id, 'details')).timeZone, 'Europe/Paris');

  const revoked = await book(90);
  const pending = await f.preview(200, 'administrator', revoked.id);
  const revokedCall = await f.request('/admin/voice-reminders', f.cookies.administrator, {
    bookingId: revoked.id, confirmation: pending.confirmation, confirmed: true,
  }, 202);
  f.config.mobile.recipients.delete(recipient);
  await f.wa.tick();
  await f.voice.tick();
  assert.equal(f.eventFor(revoked.id, 'confirmation').state, 'skipped');
  assert.equal(f.item(revokedCall.id).status, 'cancelled');
  assert.equal(f.calls.filter(call => call.body?.action === 'outbound').length, 1);
});

test('read-only template audit verifies channel, approval, language, positional fields and buttons', async t => {
  const definition = { body: 'Review {{1}}. Visit {{2}}.', parameters: ['bookingId','dashboardUrl'] };
  const f = await voiceFixture(t, { liveMock: true, extraTemplates: {
    cityhealth_appointment_reminder: definition, cityhealth_consultation_join: definition,
    cityhealth_followup_reminder: definition,
  } });
  assert.equal((await f.wa.getTemplates()).filter(row => row.eligible).length, 7);
  const defs = Object.fromEntries(Object.values(f.config.whatsapp.templates).map(item => [item.name, item.definition]));
  const remote = registry('approved', defs);
  assert.equal(templateReport(f.config.whatsapp, remote).every(row => row.eligible), true);
  remote.find(row => row.name === 'cityhealth_appointment_confirmation').components.at(-1).buttons.reverse();
  remote.find(row => row.name === 'cityhealth_appointment_reminder').language = 'en_GB';
  remote.find(row => row.name === 'cityhealth_consultation_join').components[0].text += ' {{3}}';
  remote.find(row => row.name === 'cityhealth_followup_reminder').channel_id = 'wrong-channel';
  assert.equal(templateReport(f.config.whatsapp, remote).filter(row => row.eligible).length, 3);
});
