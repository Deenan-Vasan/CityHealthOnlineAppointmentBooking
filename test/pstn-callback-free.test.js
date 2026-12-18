'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { loadConfig } = require('../backend/config');
const { standards } = require('../scripts/phase7-fixture');
const { reminderFixture, hour, minute } = require('../scripts/phase8-fixture');
const { callbackFreeCallSeconds, dialTimeoutMs } = require('../backend/services/outbound-agora');

const now = Date.UTC(2030, 3, 1, 15);
const phone = '+12025550255';
const origin = 'https://cityhealth.agoraaidemo.in';
const appId = 'a'.repeat(32);
const secret = 'd'.repeat(64);
const empty = () => Response.json({ success: true, data: { in_channel: false } });

function settings(t) {
  const directory = mkdtempSync(join(tmpdir(), 'cityhealth-callback-free-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const outbox = join(directory, 'codes');
  mkdirSync(outbox, { mode: 0o700 });
  return {
    ...standards, PORT: '3002', CITYHEALTH_DATABASE_PATH: join(directory, 'synthetic-mobile.sqlite'),
    CITYHEALTH_MOBILE_VERIFICATION: 'demo', CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX: outbox,
    CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: phone, CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS: phone,
    CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN: origin, CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL: '',
    CITYHEALTH_OUTBOUND_VOICE_GATEWAY_RELAY_SECRET: '', CITYHEALTH_WHATSAPP_DATA_KEY: secret,
    CITYHEALTH_WHATSAPP_ENABLED: 'false', CITYHEALTH_WHATSAPP_DRY_RUN: 'true', CITYHEALTH_SCRIBE_ENABLED: 'false',
    CITYHEALTH_REMINDERS_ENABLED: 'true', CITYHEALTH_REMINDERS_DRY_RUN: 'false', CITYHEALTH_REMINDER_WHATSAPP_ENABLED: 'false',
    AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: 'b'.repeat(32), OPENAI_API_KEY: 'synthetic',
    AGORA_PSTN_REGION: 'AREA_CODE_AS', VOBIZ_SIP_SRTP: 'true', VOBIZ_SIP_TRANSPORT: 'udp', VOBIZ_SIP_PORT: '5060',
    CITYHEALTH_DEV_PSTN_FROM: new Date(now).toISOString(), CITYHEALTH_DEV_PSTN_KIND: 'confirmation',
    CITYHEALTH_DEV_PSTN_LIMIT: '1', CITYHEALTH_DEV_PSTN_MINUTES: '2', CITYHEALTH_DEV_PSTN_CALLBACK_FREE: 'true',
  };
}

async function demo(t, overrides = {}) {
  const env = settings(t);
  const f = await reminderFixture(t, { ...overrides, env, filename: env.CITYHEALTH_DATABASE_PATH,
    starts: now + hour, leadMs: hour, recipient: phone });
  f.moveTo(now);
  const mobile = await f.request('/auth/mobile', null);
  const password = 'Synthetic callback-free test password';
  await f.request('/auth/register', null, { name: 'Synthetic Voice Patient', mobile: phone, password,
    confirmPassword: password, terms: true, termsVersion: mobile.termsVersion }, 201);
  const cookie = await f.request('/auth/login', null, { username: phone, password });
  const consent = optedIn => f.request('/patients/me/contact/consent', cookie, {
    channel: 'voice', optedIn, policy: mobile.voicePolicy, language: 'en-IN',
  });
  await consent(true);
  const time = now + hour * 2;
  f.store.appointments.addSlots(null, f.actors.doctor, [time]);
  const [slot] = f.store.appointments.available(f.actors.doctor, time, time + 1);
  const { appointment } = await f.request('/appointments', cookie, { slotId: slot.id }, 201);
  f.reminders.tick();
  f.moveTo(f.kind('confirmationCall', appointment.id).due_at);
  f.reminders.tick();
  const id = f.kind('confirmationCall', appointment.id).voice_id;
  return { ...f, id, consent, submissions: () => f.calls.filter(call => call.body?.action === 'outbound'),
    ends: () => f.calls.filter(call => call.body?.action === 'endcall') };
}

function observation(f, path, overrides = {}) {
  const a = f.attempt(f.id);
  assert.equal(path, '/dev/v1/channel/user/property/' + appId + '/' + a.pstn_uid + '/' + a.channel);
  assert.ok(a.provider_id && a.provider_accepted_at !== null);
  return Response.json({ success: true, data: { in_channel: true, uid: a.pstn_uid, role: 2,
    join: Math.floor(a.dialed_at / 1000), ...overrides } });
}

test('callback-free configuration is restricted to one explicitly authorized confirmation in the isolated demo', t => {
  const env = settings(t);
  assert.equal(loadConfig(env).outboundVoice.callbackFree, true);
  assert.throws(() => loadConfig({ ...env, NODE_ENV: 'production', ALLOWED_ORIGINS: origin,
    CITYHEALTH_DEV_PSTN_FROM: '', CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: '', CITYHEALTH_MOBILE_VERIFICATION: 'off',
    CITYHEALTH_OUTBOUND_VOICE_ENABLED: 'false' }), /authorized isolated synthetic demo/);
  for (const invalid of [
    { PORT: '3000' }, { CITYHEALTH_DEV_PSTN_KIND: 'reminder' }, { CITYHEALTH_DEV_PSTN_LIMIT: '2' },
    { CITYHEALTH_OUTBOUND_VOICE_LIVE_AUTHORIZED: 'false' }, { CITYHEALTH_DEV_PSTN_FROM: '' },
    { CITYHEALTH_DEV_PSTN_SAME_ORIGIN: 'true' }, { AGORA_PSTN_REGION: 'AREA_CODE_EU' },
  ]) assert.throws(() => loadConfig({ ...env, ...invalid }));
});

test('callback-free dial waits for the exact RTC participant, then records an outcome and reconciles hangup', async t => {
  let present = false;
  let rejectEnd = true;
  const f = await demo(t, {
    participant: (path, init) => {
      const auth = 'Basic ' + Buffer.from(standards.AGORA_CUSTOMER_ID + ':' + standards.AGORA_CUSTOMER_SECRET).toString('base64');
      assert.equal(init.headers.Authorization, auth);
      assert.equal(init.method, 'GET');
      return present ? observation(f, path) : empty();
    },
    end: () => rejectEnd ? Response.json({ success: false }) : null,
  });
  await f.voice.tick();
  const [dial] = f.submissions();
  assert.equal(f.submissions().length, 1);
  assert.equal(Object.hasOwn(dial.body, 'webhook_url'), false);
  assert.equal(dial.body.timeout, String(callbackFreeCallSeconds));
  assert.equal(dial.body.region, 'AREA_CODE_AS');
  assert.match(dial.body.sip, /;srtp=true$/);
  assert.equal(f.item(f.id).status, 'initiated');
  assert.equal(f.attempt(f.id).pstn_verified_at, null);
  await f.tool(f.id, 'details', {}, 409);
  await f.gateway(f.id, 'agora_bridge_start', {}, 404, undefined, true);
  present = true;
  f.advance(2000);
  await f.voice.tick();
  assert.equal((await f.tool(f.id, 'details')).verified, true);
  f.advance(5000);
  await f.voice.tick();
  assert.equal(f.store.db.get("SELECT count(*) n FROM outbound_voice_states WHERE state='agent_active'").n, 1);
  assert.equal((await f.tool(f.id, 'outcome', { outcome: 'confirmed' })).recorded, 'confirmed');
  assert.equal((await f.tool(f.id, 'outcome', { outcome: 'confirmed' })).recorded, 'confirmed');
  await f.tool(f.id, 'outcome', { outcome: 'voicemail' }, 409);
  assert.equal(f.store.db.get('SELECT count(*) n FROM reminder_attendance').n, 0);
  await f.voice.tick();
  assert.equal(f.ends().length, 0);
  f.advance(4000);
  await f.voice.tick();
  assert.equal(f.ends().length, 1);
  assert.equal(f.attempt(f.id).pstn_ended, 0);
  assert.equal(f.agents.get(f.attempt(f.id).agent_id).status, 'STOPPED');
  assert.equal(f.attempt(f.id).closed_at, null);
  rejectEnd = false;
  f.advance(5000);
  await f.voice.tick();
  assert.equal(f.ends().length, 2);
  assert.equal(f.attempt(f.id).pstn_ended, 1);
  assert.equal(f.attempt(f.id).agent_stopped, 1);
  assert.equal(f.item(f.id).status, 'completed');
  assert.equal(f.submissions().length, 1);
});

for (const scenario of ['wrong UID', 'wrong channel', 'wrong project', 'unauthorized', 'unavailable', 'never joins']) {
  test('callback-free verification fails closed when RTC returns ' + scenario, async t => {
    const f = await demo(t, { participant: path => {
      switch (scenario) {
        case 'wrong UID': return observation(f, path, { uid: f.attempt(f.id).agent_uid });
        case 'wrong channel': return observation(f, path, { channel: 'different-channel' });
        case 'wrong project': return observation(f, path, { appid: 'b'.repeat(32) });
        case 'unauthorized': return new Response(null, { status: 401 });
        case 'unavailable': return new Response(null, { status: 503 });
        default: return empty();
      }
    } });
    await f.voice.tick();
    if (scenario === 'never joins') {
      assert.equal(f.item(f.id).status, 'initiated');
      f.advance(15000);
      await f.voice.tick();
    }
    assert.equal(f.attempt(f.id).pstn_verified_at, null);
    await f.tool(f.id, 'details', {}, 409);
    assert.equal(f.ends().length, 1);
    assert.equal(f.submissions().length, 1);
  });
}

for (const expired of [true, false]) {
  test('callback-free participation cannot authorize disclosure after ' + (expired ? 'window expiry' : 'consent withdrawal'), async t => {
    let changed = false;
    const f = await demo(t, { participant: path => changed ? observation(f, path) : empty() });
    await f.voice.tick();
    changed = true;
    if (expired) f.moveTo(f.config.outboundVoice.demoWindow.until);
    else await f.consent(false);
    await f.voice.tick();
    assert.equal(f.attempt(f.id).pstn_verified_at, null);
    await f.tool(f.id, 'details', {}, 409);
    assert.equal(f.ends().length, 1);
  });
}

for (const mode of ['lost response', 'success without call ID']) {
  test('callback-free restart quarantines ' + mode + ' without redial or claiming termination', async t => {
    const f = await demo(t, { dial: () => {
      if (mode === 'lost response') throw new Error('Synthetic lost response');
      return Response.json({ success: true });
    } });
    await f.voice.tick();
    assert.equal(f.item(f.id).outcome, 'unknown');
    assert.equal(f.attempt(f.id).provider_id, null);
    await f.restartVoice();
    f.advance(5000);
    await f.restartVoice();
    assert.equal(f.attempt(f.id).agent_stopped, 1);
    assert.equal(f.attempt(f.id).closed_at, null);
    f.moveTo(f.attempt(f.id).dialed_at + dialTimeoutMs + callbackFreeCallSeconds * 1000 + 30000);
    await f.restartVoice();
    assert.equal(f.attempt(f.id).pstn_ended, 0);
    assert.equal(f.attempt(f.id).closed_at, f.clock());
    assert.equal(f.attempt(f.id).pstn_expired_unverified_at, f.clock());
    assert.equal(f.item(f.id).status, 'unknown');
    assert.equal(f.submissions().length, 1);
    assert.equal(f.ends().length, 0);
  });
}

for (const outcome of ['wrong_recipient', 'voicemail', 'opted_out', 'rejected']) {
  test('verified callback-free call records ' + outcome + ' without creating attendance', async t => {
    const f = await demo(t, { participant: path => observation(f, path) });
    await f.voice.tick();
    assert.equal((await f.tool(f.id, 'outcome', { outcome })).recorded, outcome);
    assert.equal(f.item(f.id).outcome, outcome);
    assert.equal(f.store.db.get('SELECT count(*) n FROM reminder_attendance').n, 0);
    await f.voice.tick();
    assert.equal(f.ends().length, 0);
    f.advance(4000);
    await f.voice.tick();
    assert.equal(f.ends().length, 1);
    if (outcome === 'opted_out') assert.equal(f.store.db.get('SELECT enabled FROM outbound_voice_preferences').enabled, 0);
  });
}
