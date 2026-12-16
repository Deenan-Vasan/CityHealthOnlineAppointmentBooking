'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test, before } = require('node:test');
const { createApp } = require('../backend/app');
const { loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { hashPassword } = require('../backend/services/auth');
const { normalizeMobile } = require('../backend/services/mobile');

const password = 'Synthetic mobile fixture password';
const newPassword = 'Synthetic replacement password';
const number = '+12025550101';
const secondNumber = '+12025550102';
const minute = 60_000;
let hash;

before(async () => { hash = await hashPassword(password); });

async function fixture(t) {
  let now = Date.parse('2030-01-15T13:00:00Z');
  const clock = () => now;
  const store = createStore({ clock });
  for (const [id, role] of [['legacy', 'patient'], ['clinician', 'doctor'], ['operator', 'administrator']]) {
    store.accounts.create({ id, username: id, role, displayName: 'Synthetic ' + id, password: hash });
  }
  store.appointments.addSlots('operator', 'clinician', [now + 30 * minute, now + 60 * minute]);
  const config = loadConfig({ CITYHEALTH_WHATSAPP_DATA_KEY: 'a'.repeat(64) });
  config.mobile.mode = 'synthetic';
  const sent = new Map();
  const logs = [];
  const mobileAdapter = { accepts: () => true, async send(message) { sent.set(message.id, message); } };
  const logger = { error: (...args) => logs.push(args), warn: (...args) => logs.push(args) };
  const server = createApp({ config, store, clock, mobileAdapter, logger }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const api = 'http://127.0.0.1:' + server.address().port + '/api';
  async function request(route, body, cookie, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' });
    const response = await fetch(api + route, { headers, method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body) });
    return { status: response.status, data: response.status === 204 ? null : await response.json(),
      cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const login = (username, secret = password) => request('/auth/login', { username, password: secret });
  const { data: policies } = await request('/auth/mobile');
  delete policies.verificationAvailable;
  const registration = { name: 'Synthetic New Patient', mobile: number, password, confirmPassword: password, terms: true, ...policies };
  async function codeFor(challengeId) {
    for (let attempt = 0; attempt < 20; attempt++) {
      if (sent.has(challengeId)) return sent.get(challengeId).code;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Synthetic provider received no challenge');
  }
  async function register(overrides = {}) {
    const started = await request('/auth/register/start', { ...registration, ...overrides });
    assert.equal(started.status, 202);
    assert.deepEqual(Object.keys(started.data).sort(), ['challengeId', 'expiresAt']);
    const { challengeId } = started.data;
    const code = await codeFor(challengeId);
    assert.equal((await request('/auth/register/verify', { challengeId, code })).status, 201);
    return { challengeId, code };
  }
  return { store, config, sent, logs, request, login, policies, registration, register, codeFor, advance: ms => { now += ms; } };
}

test('mobile normalization supports explicit country codes and the Indian default', () => {
  assert.equal(normalizeMobile(' +91 (98765) 43210 '), '+919876543210');
  assert.equal(normalizeMobile('98765 43210'), '+919876543210');
  assert.equal(normalizeMobile('0044 7700 900123'), '+447700900123');
  assert.equal(normalizeMobile('0047 123456'), '+47123456');
  assert.equal(normalizeMobile('(202) 555-0101'), '+912025550101');
  for (const input of ['+012345678','+12','+1 abc','+1+2025550101','+1234567890123456','a@example.test', null]) {
    assert.equal(normalizeMobile(input), null);
  }
});

test('registration creates an email-free patient and MRN only after proof and preserves legacy logins', async t => {
  const f = await fixture(t);
  const started = await f.request('/auth/register/start', f.registration);
  const { challengeId } = started.data;
  const code = await f.codeFor(challengeId);
  assert.equal((await f.login(number)).status, 401);
  assert.equal(f.store.db.get("SELECT count(*) AS total FROM users WHERE role='patient'").total, 1);
  const pending = f.store.db.get('SELECT * FROM mobile_verification_challenges WHERE id=?', challengeId);
  assert.notEqual(pending.code_hash, code);
  assert.doesNotMatch(pending.details_sealed, /Synthetic|12025550101/);
  assert.equal((await f.request('/auth/register/verify', { challengeId, code })).status, 201);
  assert.equal((await f.request('/auth/register/verify', { challengeId, code })).status, 400);
  const signed = await f.login('+1 (202) 555-0101');
  assert.equal(signed.status, 200);
  assert.equal(signed.data.user.role, 'patient');
  assert.deepEqual(Object.keys(signed.data.user).sort(), ['displayName', 'id', 'role']);
  const id = signed.data.user.id;
  const internal = f.store.accounts.byId(id);
  assert.equal((await f.login(internal.username)).status, 400);
  assert.equal((await f.login('legacy')).status, 200);
  assert.equal((await f.login('clinician')).status, 200);
  assert.equal((await f.login('operator')).status, 200);
  assert.equal(f.store.accounts.byId('legacy').password, hash);
  assert.match(f.store.accounts.patient(id).mrn, /^MRN-[A-F0-9]{20}$/);
  assert.notEqual(f.store.accounts.patient(id).mrn, f.store.accounts.patient('legacy').mrn);
  const row = f.store.db.get('SELECT * FROM whatsapp_contacts WHERE patient_id=?', id);
  assert.ok(row.mobile_sealed && row.mobile_hash && !row.phone_sealed);
  assert.notEqual(row.mobile_hash, number);
  const readiness = await f.request('/patients/me/notification-readiness', undefined, signed.cookie);
  const { whatsapp, voice, scheduler, ...patientReadiness } = readiness.data;
  assert.equal(whatsapp.enabled || voice.enabled || scheduler.enabled, false);
  assert.deepEqual(patientReadiness, { registeredMobile: true, mobileVerified: true, mockMobileVerification: true, whatsappConsent: false,
    whatsappVerified: false, voiceConsent: false, voiceVerified: true, setupIncomplete: true });
  const slot = f.store.appointments.available('clinician', 0, Date.parse('2030-01-16'))[0];
  const booked = await f.request('/appointments', { slotId: slot.id }, signed.cookie);
  assert.equal(booked.status, 201);
  assert.deepEqual((await f.request('/patients/me/contact', undefined, signed.cookie)).data.whatsappHistory, []);
  assert.ok(!JSON.stringify(f.logs).includes(number));
});

test('validates registration fields and protects against duplicate numbers and enumeration', async t => {
  const f = await fixture(t);
  for (const extra of [{ role: 'doctor' }, { role: 'administrator' }, { email: 'synthetic@example.test' }, { name: ' ' },
    { mobile: '+012' }, { terms: false }, { password: 'short', confirmPassword: 'short' },
    { confirmPassword: 'different' }, { whatsapp: true, whatsappPolicy: 'old' }]) {
    assert.equal((await f.request('/auth/register/start', { ...f.registration, ...extra })).status, 400);
  }
  // Move to a fresh limiter for valid requests.
  const g = await fixture(t);
  await g.register();
  g.advance(minute);
  const duplicate = await g.request('/auth/register/start', { ...g.registration, mobile: '+1 202 555 0101' });
  assert.equal(duplicate.status, 202);
  assert.deepEqual(Object.keys(duplicate.data).sort(), ['challengeId','expiresAt']);
  assert.equal(g.sent.has(duplicate.data.challengeId), false);
  const unknown = await g.request('/auth/recovery/start', { mobile: secondNumber });
  assert.equal(unknown.status, 202);
  assert.deepEqual(Object.keys(unknown.data).sort(), ['challengeId','expiresAt']);
  assert.equal(g.sent.has(unknown.data.challengeId), false);
  assert.equal((await g.request('/auth/register/verify', { challengeId: duplicate.data.challengeId, code: '111111' })).status, 400);
  assert.equal(g.store.db.get("SELECT count(*) AS total FROM users WHERE role='patient'").total, 2);
});

test('enforces purpose, origin, cooldown, maximum guesses and expiry', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/auth/register/start', f.registration, null, { Origin: 'https://untrusted.invalid' })).status, 403);
  const first = await f.request('/auth/register/start', f.registration);
  const { challengeId } = first.data;
  const code = await f.codeFor(challengeId);
  assert.equal((await f.request('/auth/register/start', f.registration)).status, 429);
  assert.equal((await f.request('/auth/recovery/verify', { challengeId, code, password, confirmPassword: password })).status, 400);
  const incorrect = code === '111111' ? '222222' : '111111';
  for (let i = 0; i < 5; i++) assert.equal((await f.request('/auth/register/verify', { challengeId, code: incorrect })).status, 400);
  assert.equal((await f.request('/auth/register/verify', { challengeId, code })).status, 400);
  const second = await f.request('/auth/register/start', { ...f.registration, mobile: secondNumber });
  const nextCode = await f.codeFor(second.data.challengeId);
  f.advance(10 * minute);
  assert.equal((await f.request('/auth/register/verify', { challengeId: second.data.challengeId, code: nextCode })).status, 400);
  for (let i = 0; i < 4; i++) {
    f.advance(minute);
    assert.equal((await f.request('/auth/recovery/start', { mobile: number })).status, 202);
  }
  f.advance(minute);
  assert.equal((await f.request('/auth/recovery/start', { mobile: number })).status, 429);
});

test('profile authorization, mobile changes and consent are tied to the verified destination', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/patients/me/contact')).status, 401);
  const doctor = await f.login('clinician');
  assert.equal((await f.request('/patients/me/contact', undefined, doctor.cookie)).status, 403);
  const legacy = await f.login('legacy');
  const otherSession = await f.login('legacy');
  const mrn = f.store.accounts.patient('legacy').mrn;
  assert.equal((await f.request('/patients/me/contact/start', { mobile: number, currentPassword: 'bad' }, legacy.cookie)).status, 400);
  const start = await f.request('/patients/me/contact/start', { mobile: number, currentPassword: password }, legacy.cookie);
  const proof = { challengeId: start.data.challengeId, code: await f.codeFor(start.data.challengeId) };
  assert.equal((await f.request('/patients/me/contact/verify', proof, otherSession.cookie)).status, 400);
  assert.equal((await f.request('/patients/me/contact/verify', proof, legacy.cookie)).status, 204);
  assert.equal((await f.request('/auth/session', undefined, otherSession.cookie)).status, 401);
  const { cookie } = await f.login(number);
  const profile = await f.request('/patients/me/contact', undefined, cookie);
  assert.equal(profile.data.maskedMobile, '•••• 0101');
  assert.ok(!JSON.stringify(profile.data).includes(number));
  assert.equal((await f.request('/patients/me', { name: 'Synthetic Updated Name' }, cookie)).status, 200);
  const wa = { channel: 'whatsapp', optedIn: true, policy: f.policies.whatsappPolicy };
  const voice = { channel: 'voice', optedIn: true, policy: f.policies.voicePolicy, language: profile.data.voiceLanguage };
  const save = body => f.request('/patients/me/contact/consent', body, cookie);
  const whatsapp = await save(wa);
  assert.equal(whatsapp.data.whatsappConsent, true);
  assert.equal(whatsapp.data.whatsappVerified, false);
  assert.equal(whatsapp.data.voiceConsent, false);
  assert.equal((await save(voice)).data.voiceConsent, true);
  assert.equal((await save({ channel: 'whatsapp', optedIn: false })).data.voiceConsent, true);
  assert.equal((await save(wa)).data.whatsappConsent, true);
  assert.equal((await save({ channel: 'voice', optedIn: false })).data.whatsappConsent, true);
  assert.equal((await save(voice)).data.voiceConsent, true);
  assert.equal((await f.request('/patients/me/whatsapp/verification', {}, cookie)).status, 503);
  const reassign = await f.request('/patients/me/contact/start', { mobile: secondNumber, currentPassword: password }, cookie);
  assert.equal((await f.login(secondNumber)).status, 401);
  assert.equal((await f.request('/patients/me/contact/verify', {
    challengeId: reassign.data.challengeId, code: await f.codeFor(reassign.data.challengeId),
  }, cookie)).status, 204);
  assert.equal((await f.login(number)).status, 401);
  const newLogin = await f.login(secondNumber);
  const changed = await f.request('/patients/me/contact', undefined, newLogin.cookie);
  assert.equal(changed.data.name, 'Synthetic Updated Name');
  assert.equal(changed.data.whatsappConsent, false);
  assert.equal(changed.data.voiceConsent, false);
  assert.equal(f.store.accounts.patient('legacy').mrn, mrn);
  assert.equal(f.store.accounts.byId('legacy').password, hash);
  const waHistory = f.store.db.all("SELECT action,policy,destination_hash FROM whatsapp_consent_history WHERE patient_id='legacy'");
  assert.ok(waHistory.every(row => row.policy === f.policies.whatsappPolicy && row.destination_hash));
  const voiceHistory = f.store.db.all("SELECT consent_version,destination_hash FROM outbound_voice_audit WHERE patient_id='legacy'");
  assert.ok(voiceHistory.every(row => row.consent_version === f.policies.voicePolicy && row.destination_hash));
});

test('password recovery uses a verified mobile once and revokes all old sessions', async t => {
  const f = await fixture(t);
  await f.register({ whatsapp: true, voice: true });
  const a = await f.login(number);
  const b = await f.login(number);
  const profile = await f.request('/patients/me/contact', undefined, a.cookie);
  assert.equal(profile.data.whatsappConsent, true);
  assert.equal(profile.data.voiceConsent, true);
  f.advance(minute);
  const recovery = await f.request('/auth/recovery/start', { mobile: number });
  const challengeId = recovery.data.challengeId;
  const body = { challengeId, code: await f.codeFor(challengeId), password: newPassword, confirmPassword: newPassword };
  assert.equal((await f.request('/auth/recovery/verify', body, a.cookie)).status, 204);
  assert.equal((await f.request('/auth/recovery/verify', body)).status, 400);
  assert.equal((await f.request('/auth/session', undefined, a.cookie)).status, 401);
  assert.equal((await f.request('/auth/session', undefined, b.cookie)).status, 401);
  assert.equal((await f.login(number)).status, 401);
  assert.equal((await f.login(number, newPassword)).status, 200);
});

test('synthetic verification is rejected in production and mobile flows default to off', async t => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://cityhealth-fixtures.com',
    CITYHEALTH_MOBILE_VERIFICATION: 'synthetic' }), /Synthetic mobile verification requires/);
  assert.throws(() => loadConfig({ ALLOWED_ORIGINS: 'http://192.168.1.3', CITYHEALTH_MOBILE_VERIFICATION: 'synthetic',
    CITYHEALTH_WHATSAPP_DATA_KEY: 'a'.repeat(64) }), /Synthetic mobile verification requires/);
  const f = await fixture(t);
  await f.register();
  f.advance(minute);
  f.config.mobile.mode = 'off';
  const store = f.store;
  const server = createApp({ config: f.config, store, logger: { warn() {}, error() {} } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (route, body) => fetch('http://127.0.0.1:' + server.address().port + '/api' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' }, body: JSON.stringify(body),
  });
  assert.equal((await request('/auth/register/start', f.registration)).status, 503);
  assert.equal((await request('/auth/recovery/start', { mobile: number })).status, 503);
  assert.equal((await request('/auth/login', { username: number, password })).status, 401);
  assert.equal((await request('/auth/login', { username: 'legacy', password })).status, 200);
});
