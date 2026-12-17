'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test, before, after } = require('node:test');
const { AccessToken2, kRtcServiceType, kRtmServiceType } = require('agora-token/src/AccessToken2');
const { createApp } = require('../backend/app');
const { loadConfig } = require('../backend/config');
const { hashPassword } = require('../backend/services/auth');
const { canAccessAppointment } = require('../backend/services/rtc');
const { createStore } = require('../backend/db/store');
const { localClock } = require('../backend/services/booking-time');

const origin = 'https://cityhealth-fixtures.com';
const syntheticPassword = 'fixture password for test only';
const transportCalls = [];
const logs = [];
let server, base, config, ownerCookie, otherCookie, room, store, slotStart;
let now = Date.now();
let upstreamFailure = false;
let pendingJoin;
let onJoin;
const stoppedAgents = new Set();
let ambiguousJoin = false;
let listResult;

function mockTransport(url, options) {
  transportCalls.push({ url, options });
  if (upstreamFailure) {
    throw new Error('fixture failure containing private material');
  }
  if (url.endsWith('/join') && pendingJoin) {
    onJoin();
    return pendingJoin;
  }
  if (url.endsWith('/join') && ambiguousJoin) {
    return { ok: false, status: 504, headers: new Headers({ 'x-request-id': '9af1257c967b4c0cb782508a2dd5b132' }),
      json: async () => ({ reason: 'TaskOperationTimeout', code: 504, detail: 'private material' }) };
  }
  if (url.includes('/agents?') && ambiguousJoin) {
    return listResult;
  }
  if (url.endsWith('/join')) return response({ agent_id: 'agent-fixture', private: 'fixture extra secret' });
  if (url.endsWith('/turns')) return response({ turns: [{ turn_id: 1, content: 'private test transcript' }] });
  if (url.endsWith('/leave')) stoppedAgents.add(url.slice(0, -6).split('/').at(-1));
  if (stoppedAgents.has(url.split('/').at(-1))) return response({ status: 'STOPPED' });
  return response({ status: 'RUNNING', private: 'fixture extra secret' });
}
const response = value => ({ ok: true, json: async () => value });

async function request(path, { body, cookie, requestOrigin = origin, addHeader = true, method } = {}) {
  const headers = {};
  if (requestOrigin) headers.Origin = requestOrigin;
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    if (addHeader) headers['X-CityHealth-Request'] = '1';
  }
  return fetch(base + path, { headers, method: method || (body === undefined ? 'GET' : 'POST'),
    body: body === undefined ? undefined : JSON.stringify(body) });
}

async function login(username) {
  const result = await request('/api/auth/login', { body: { username, password: syntheticPassword } });
  assert.equal(result.status, 200);
  const header = result.headers.get('set-cookie');
  assert.match(header, /^__Host-cityhealth=[a-f0-9]{64};/);
  for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(header.includes(attribute));
  assert.equal(JSON.stringify(await result.json()).includes('password'), false);
  return header.split(';')[0];
}

before(async () => {
  const password = await hashPassword(syntheticPassword);
  const accounts = ['patient', 'patient', 'doctor', 'administrator'].map((role, index) =>
    ({ id: 'user-' + index, username: 'fixture-' + index, displayName: 'Synthetic user ' + index, role, password }));
  config = loadConfig({
    NODE_ENV: 'production', ALLOWED_ORIGINS: origin, CITYHEALTH_ACCOUNTS_JSON: JSON.stringify(accounts),
    AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32),
    AGORA_CUSTOMER_ID: 'fixture-customer', AGORA_CUSTOMER_SECRET: 'fixture-basic-secret',
    OPENAI_API_KEY: 'fixture-openai', MURF_API_KEY: 'fixture-murf', MURF_VOICE_ID: 'fixture-voice',
    ANAM_API_KEY: 'fixture-anam', ANAM_AVATAR_ID: 'fixture-avatar',
  });
  const logger = { warn: (...items) => logs.push(items), error: (...items) => logs.push(items) };
  store = createStore({ clock: () => now, developmentAccounts: config.accounts });
  slotStart = new Date(now).setUTCHours(8, 30, 0, 0) + 86400000;
  store.appointments.addSlots(null, 'user-2', [slotStart]);
  server = createApp({ config, store, transport: mockTransport, logger, clock: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  server?.closeAllConnections();
  if (server) await new Promise(resolve => server.close(resolve));
  store?.close();
});

test('allowlisted site assets and manual roster work; backend and legacy paths do not', async () => {
  for (const path of ['/', '/index.html', '/css/booking.css', '/js/auth.js', '/js/agora.js', '/js/booking.js']) {
    const result = await request(path);
    assert.equal(result.status, 200, path);
    assert.equal(result.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((await result.text()).length > 10);
  }
  const html = await (await request('/')).text();
  assert.match(html, /manualBookingForm/);
  assert.doesNotMatch(html, /cityHealthPatientCardOnlyFix/);
  for (const path of ['/.env', '/.env.example', '/server.js', '/backend/config/agent-prompts.js',
    '/CityHealthOnlineAppointmentBooking-main/server.js', '/%2e%2e%2fserver.js', '/.git/config',
    '/package.json', '/api/patients/lookup']) {
    assert.equal((await request(path)).status, 404, path);
  }
  assert.equal((await request('/api/doctors')).status, 200);
  assert.equal((await request('/api/doctors?specialty=__proto__')).status, 400);
  assert.equal((await request('/api/doctors?specialty=ENT&specialty=other')).status, 400);
});

test('CORS rejects other origins and mutations require a JSON intent header', async () => {
  const denied = await request('/api/auth/login', {
    body: { username: 'fixture-0', password: syntheticPassword }, requestOrigin: 'https://other.test',
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('access-control-allow-origin'), null);
  const allowed = await request('/api/config');
  assert.equal(allowed.headers.get('access-control-allow-origin'), origin);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');
  assert.equal(allowed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await allowed.json(), { voiceEnabled: true, agentStartupTimeoutMs: 60000, rtcLogLevel: 3 });
  assert.equal((await request('/api/auth/login', { body: {}, addHeader: false })).status, 415);
  const malformed = await fetch(base + '/api/auth/login', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' }, body: '{"password":' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { error: 'Invalid request.' });
  const excessive = await request('/api/auth/login', { body: { password: 'x'.repeat(9000) } });
  assert.equal(excessive.status, 413);
});

test('authentication, protected profile, and patient/doctor/administrator roles', async () => {
  for (const path of ['/api/auth/session', '/api/patients/me', '/api/agent/status/agent-fixture']) {
    assert.equal((await request(path)).status, 401);
  }
  assert.equal((await request('/api/token', { body: { flow: 'booking' } })).status, 401);
  const invalid = await request('/api/auth/login', {
    body: { username: 'fixture-0', password: 'wrong' },
  });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.headers.get('set-cookie'), null);
  ownerCookie = await login('fixture-0');
  otherCookie = await login('fixture-1');
  const profile = await request('/api/patients/me', { cookie: ownerCookie });
  assert.deepEqual(await profile.json(), { patient: { name: 'Synthetic user 0' } });
  for (const [username, role] of [['fixture-2', 'doctor'], ['fixture-3', 'administrator']]) {
    const cookie = await login(username);
    const data = await (await request('/api/auth/session', { cookie })).json();
    assert.equal(data.user.role, role);
    assert.equal((await request('/api/patients/me', { cookie })).status, 403);
    assert.equal((await request('/api/token', { body: { flow: 'booking' }, cookie })).status, 403);
  }
});

function rtcPayload(token, rtmUid) {
  assert.match(token, /^007/);
  const decoded = new AccessToken2();
  decoded.from_string(token);
  assert.deepEqual(Object.keys(decoded.services), rtmUid === undefined ?
    [String(kRtcServiceType)] : [String(kRtcServiceType), String(kRtmServiceType)]);
  if (rtmUid !== undefined) assert.equal(decoded.services[kRtmServiceType].__user_id.toString(), rtmUid);
  const service = decoded.services[kRtcServiceType];
  return { channel: service.__channel_name.toString(), uid: service.__uid.toString(), seconds: decoded.expire };
}

test('RTC uses server-assigned channel and UID, locks access to the owning session, and renews', async () => {
  const arbitrary = { flow: 'booking', channel: 'unrelated', uid: 123 };
  assert.equal((await request('/api/token', { cookie: ownerCookie, body: arbitrary })).status, 400);
  assert.equal((await request('/api/token?channel=unrelated&uid=123', { cookie: ownerCookie })).status, 404);
  const result = await request('/api/token', { cookie: ownerCookie, body: { flow: 'booking' } });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  room = await result.json();
  assert.match(room.channel, /^cityhealth-[a-f0-9]{32}$/);
  assert.equal(new Set([room.uid, room.agentUid, room.avatarUid]).size, 3);
  assert.ok(room.uid && room.agentUid && room.avatarUid);
  assert.deepEqual(rtcPayload(room.token), { channel: room.channel, uid: String(room.uid), seconds: 600 });
  const renewed = await (await request('/api/token', { cookie: ownerCookie, body: { roomId: room.roomId } })).json();
  assert.deepEqual(rtcPayload(renewed.token), rtcPayload(room.token));
  assert.equal((await request('/api/token', { cookie: otherCookie, body: { roomId: room.roomId } })).status, 404);
  assert.equal((await request('/api/token', { cookie: ownerCookie, body: { flow: 'booking' } })).status, 409);
});

test('agent REST integration preserves providers, uses service-specific tokens, and projects responses', async () => {
  const start = { roomId: room.roomId, timeZone: 'Asia/Kolkata' };
  for (const body of [{ ...start, systemPrompt: 'fixture prompt override' }, { ...start, timeZone: 'Unknown/Time' }]) {
    assert.equal((await request('/api/agent/start', { cookie: ownerCookie, body })).status, 400);
  }
  assert.equal((await request('/api/agent/start', { cookie: otherCookie, body: start })).status, 404);
  const result = await request('/api/agent/start', { cookie: ownerCookie, body: start });
  assert.equal(result.status, 201);
  assert.deepEqual(await result.json(), {
    agent_id: 'agent-fixture', timeZone: new Intl.DateTimeFormat('en', { timeZone: 'Asia/Kolkata' }).resolvedOptions().timeZone,
    availabilityVersion: 1, localDate: localClock('Asia/Kolkata')(now).localDate,
  });
  const call = transportCalls.find(entry => entry.url.endsWith('/join'));
  assert.equal(call.options.headers.Authorization, 'Basic ' + Buffer.from('fixture-customer:fixture-basic-secret').toString('base64'));
  assert.equal(call.options.redirect, 'error');
  const { properties } = JSON.parse(call.options.body);
  assert.equal(properties.channel, room.channel);
  assert.equal(properties.agent_rtc_uid, String(room.agentUid));
  assert.deepEqual(properties.remote_rtc_uids, [String(room.uid)]);
  assert.deepEqual(rtcPayload(properties.token, String(room.agentUid)),
    { channel: room.channel, uid: String(room.agentUid), seconds: 3600 });
  assert.equal(properties.avatar.vendor, 'anam');
  assert.equal(properties.avatar.params.agora_uid, String(room.avatarUid));
  assert.deepEqual(rtcPayload(properties.avatar.params.agora_token),
    { channel: room.channel, uid: String(room.avatarUid), seconds: 3600 });
  assert.equal(properties.llm.params.model, 'gpt-4o');
  const local = localClock('Asia/Kolkata')(slotStart);
  const slotPath = '/api/agent/booking-slots?' + new URLSearchParams({
    roomId: room.roomId, doctorId: 'user-2', date: local.localDate,
  });
  const localized = await (await request(slotPath, { cookie: ownerCookie })).json();
  const [slot] = localized.slots;
  assert.deepEqual({ localTime: slot.localTime, period: slot.period, utcOffset: slot.utcOffset },
    { localTime: '2:00 PM', period: 'afternoon', utcOffset: '+05:30' });
  assert.equal(slot.starts_at, new Date(slotStart).toISOString());
  assert.ok(properties.llm.system_messages[0].content.includes(JSON.stringify([
    slot.localTime, slot.period, slot.utcOffset, slot.id, slot.starts_at,
  ])));
  assert.equal((await request(slotPath, { cookie: otherCookie })).status, 404);
  const updatePath = '/api/agent/booking-time';
  const changeZone = { roomId: room.roomId, timeZone: 'Asia/Tokyo' };
  assert.equal((await request(updatePath, { cookie: otherCookie, body: changeZone })).status, 404);
  const updated = await request(updatePath, { cookie: ownerCookie, body: changeZone });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).availabilityVersion, 2);
  const update = transportCalls.find(entry => entry.url.endsWith('/agents/agent-fixture/update'));
  assert.match(JSON.parse(update.options.body).properties.llm.system_messages[0].content, /"5:30 PM","evening","\+09:00"/);
  const changed = await (await request(slotPath, { cookie: ownerCookie })).json();
  assert.equal(changed.slots[0].id, slot.id);
  assert.equal(changed.slots[0].localTime, '5:30 PM');
  assert.equal(changed.slots[0].period, 'evening');
  const selection = { roomId: room.roomId, doctorId: 'user-2', slotId: slot.id,
    startsAt: slot.starts_at, availabilityVersion: 2 };
  const selectSlot = body => request('/api/agent/booking-selection', { cookie: ownerCookie, body });
  assert.equal((await selectSlot({ ...selection, availabilityVersion: 1 })).status, 409);
  assert.equal((await selectSlot({ ...selection, startsAt: new Date(slotStart + 60000).toISOString() })).status, 409);
  assert.deepEqual(await (await selectSlot(selection)).json(),
    { doctor_id: 'user-2', slot_id: slot.id, starts_at: slot.starts_at });
  const reviewPath = '/api/doctors/user-2/availability/' + slot.id;
  assert.deepEqual((await (await request(reviewPath, { cookie: ownerCookie })).json()).slot,
    { id: slot.id, doctorId: 'user-2', startsAt: slot.startsAt, endsAt: slot.endsAt });
  const reserve = await request('/api/appointments', { cookie: otherCookie, body: { slotId: slot.id } });
  assert.equal(reserve.status, 201);
  assert.equal((await reserve.json()).appointment.startsAt, slotStart);
  assert.equal((await request(reviewPath, { cookie: ownerCookie })).status, 409);
  assert.equal((await selectSlot(selection)).status, 409);
  assert.deepEqual((await (await request(slotPath, { cookie: ownerCookie })).json()).slots, []);
  assert.equal((await request('/api/appointments', { cookie: ownerCookie, body: { slotId: slot.id } })).status, 409);
  assert.deepEqual(properties.llm.predefined_tools, ['_publish_message']);
  assert.equal(properties.tts.vendor, 'murf');
  assert.equal(properties.tts.params.model, 'FALCON');
  assert.equal(properties.parameters.data_channel, 'datastream');
  assert.equal(properties.parameters.enable_error_message, true);
  assert.equal(properties.advanced_features.enable_rtm, true);
  assert.ok(room.agentUid > 0 && room.agentUid <= 0x7fffffff);
  assert.ok(room.uid > 0 && room.uid <= 0x7fffffff);
  assert.equal((await request('/api/agent/start', { cookie: ownerCookie, body: start })).status, 409);
  assert.equal((await request('/api/token', { cookie: ownerCookie, body: { flow: 'widget' } })).status, 409);
  const status = '/api/agent/status/agent-fixture';
  const turns = '/api/agent/turns/agent-fixture';
  assert.equal((await request(status, { cookie: otherCookie })).status, 404);
  assert.equal((await request(turns, { cookie: otherCookie })).status, 404);
  assert.deepEqual(await (await request(status, { cookie: ownerCookie })).json(), { status: 'RUNNING' });
  assert.deepEqual(await (await request(turns, { cookie: ownerCookie })).json(), { turns: [{ turn_id: 1 }] });
  assert.equal((await request('/api/agent/stop', { cookie: otherCookie, body: { roomId: room.roomId } })).status, 404);
  upstreamFailure = true;
  const failure = await request(status, { cookie: ownerCookie });
  upstreamFailure = false;
  assert.equal(failure.status, 502);
  assert.deepEqual(await failure.json(), { error: 'The voice service is temporarily unavailable.' });
  assert.doesNotMatch(JSON.stringify(logs), /private material|fixture-basic-secret|fixture-openai|fixture-anam|fixture-murf/);
  assert.equal((await request('/api/agent/stop', { cookie: ownerCookie, body: { roomId: room.roomId } })).status, 200);
  assert.equal((await request('/api/token', { cookie: ownerCookie, body: { roomId: room.roomId } })).status, 404);
});

test('closing during join stops the late agent and frees the room', async () => {
  const grant = await request('/api/token', { cookie: ownerCookie, body: { flow: 'widget' } });
  const allocated = await grant.json();
  let finish;
  const observed = new Promise(resolve => { onJoin = resolve; });
  pendingJoin = new Promise(resolve => { finish = resolve; });
  try {
    const joining = request('/api/agent/start', { cookie: ownerCookie, body: { roomId: allocated.roomId } });
    await observed;
    assert.equal((await request('/api/agent/start', { cookie: ownerCookie, body: { roomId: allocated.roomId } })).status, 409);
    assert.equal((await request('/api/token', { cookie: ownerCookie, body: { flow: 'booking' } })).status, 409);
    assert.equal((await request('/api/agent/stop', { cookie: ownerCookie, body: { roomId: allocated.roomId } })).status, 200);
    finish(response({ agent_id: 'late-agent' }));
    assert.equal((await joining).status, 409);
    assert.ok(transportCalls.some(call => call.url.endsWith('/late-agent/leave')));
    const reopened = await request('/api/token', { cookie: ownerCookie, body: { flow: 'widget' } });
    assert.equal(reopened.status, 200);
    assert.equal((await request('/api/agent/stop', { cookie: ownerCookie, body: { roomId: (await reopened.json()).roomId } })).status, 200);
  } finally {
    pendingJoin = null;
    onJoin = null;
  }
});

test('an ambiguous join uses the original channel to stop a recovered agent before retry', async () => {
  const grant = await request('/api/token', { cookie: ownerCookie, body: { flow: 'booking' } });
  const allocated = await grant.json();
  ambiguousJoin = true;
  let resolveList;
  listResult = new Promise(resolve => { resolveList = resolve; });
  try {
    assert.equal((await request('/api/agent/start', { cookie: ownerCookie, body: { roomId: allocated.roomId } })).status, 502);
    const list = transportCalls.find(call => call.url.includes('/agents?'));
    assert.equal(new URL(list.url).searchParams.get('channel'), allocated.channel);
    assert.equal(new URL(list.url).searchParams.get('state'), '0,1,2,3');
    assert.equal((await request('/api/token', { cookie: ownerCookie, body: { flow: 'booking' } })).status, 409);
    assert.equal(stoppedAgents.has('recovered-agent'), false);
    assert.ok(!logs.flat().some(entry => typeof entry === 'object' && JSON.stringify(entry).includes('private material')));
    assert.ok(logs.flat().some(entry => entry?.requestId === '9af1257c967b4c0cb782508a2dd5b132' &&
      entry.upstreamStatus === 504 && entry.providerCode === 504 && entry.reason === 'TaskOperationTimeout' &&
      entry.timeout === 'upstream_timeout' && Number.isInteger(entry.elapsedMs)));
    resolveList(response({ data: { list: [{ agent_id: 'recovered-agent', status: 'RUNNING' }] } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(stoppedAgents.has('recovered-agent'));
    assert.equal((await request('/api/token', { cookie: ownerCookie, body: { flow: 'booking' } })).status, 200);
  } finally {
    resolveList(response({ data: { list: [] } }));
    ambiguousJoin = false;
  }
});

test('sign-out revokes the cookie and idle expiry rejects the original session', async () => {
  const result = await request('/api/auth/logout', { cookie: ownerCookie, body: {} });
  assert.equal(result.status, 204);
  assert.match(result.headers.get('set-cookie'), /__Host-cityhealth=;/);
  assert.equal((await request('/api/auth/session', { cookie: ownerCookie })).status, 401);
  now += 31 * 60 * 1000;
  assert.equal((await request('/api/auth/session', { cookie: otherCookie })).status, 401);
});

test('login is rate limited and voice configuration fails closed', async () => {
  let result;
  for (let i = 0; i < 11; i++) result = await request('/api/auth/login', { body: {} });
  assert.equal(result.status, 429);
  assert.ok(result.headers.get('retry-after'));
  assert.equal(loadConfig({}).agora.enabled, false);
  assert.equal(loadConfig({ AGORA_APP_ID: '1'.repeat(32) }).agora.rtcEnabled, false);
  const rtcOnly = loadConfig({ AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32) });
  assert.equal(rtcOnly.agora.rtcEnabled, true);
  assert.equal(rtcOnly.agora.enabled, false);
  assert.equal(loadConfig({ CITYHEALTH_RTC_LOG_LEVEL: '0' }).rtcLogLevel, 0);
  assert.equal(loadConfig({ NODE_ENV: 'production', ALLOWED_ORIGINS: origin, CITYHEALTH_RTC_LOG_LEVEL: '0' }).rtcLogLevel, 3);
  assert.throws(() => loadConfig({ CITYHEALTH_RTC_LOG_LEVEL: '5' }), /Invalid RTC log level/);
  assert.throws(() => loadConfig({ NODE_ENV: 'production', ALLOWED_ORIGINS: 'http://localhost:3000' }));
});

test('consultation policy only authorizes assigned participants of a scheduled appointment', () => {
  const appointment = { status: 'scheduled', patientId: 'p', doctorId: 'd' };
  assert.equal(canAccessAppointment({ id: 'p', role: 'patient' }, appointment), true);
  assert.equal(canAccessAppointment({ id: 'd', role: 'doctor' }, appointment), true);
  assert.equal(canAccessAppointment({ id: 'p', role: 'doctor' }, appointment), false);
  assert.equal(canAccessAppointment({ id: 'p', role: 'administrator' }, appointment), false);
  assert.equal(canAccessAppointment({ id: 'other', role: 'patient' }, appointment), false);
  assert.equal(canAccessAppointment({ id: 'p', role: 'patient' }, { ...appointment, status: 'cancelled' }), false);
  assert.equal(canAccessAppointment(null, null), false);
  assert.equal(canAccessAppointment({ role: 'doctor' }, { status: 'scheduled' }), false);
});
