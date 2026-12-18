'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { openDatabase } = require('../backend/db/sqlite');
const { reminderFixture, hour, minute } = require('../scripts/phase8-fixture');
const { callingWindow, zoneName } = require('../backend/services/reminder-time');
const { reminderRepository } = require('../backend/db/reminders');
const { reminderConfig } = require('../backend/config/reminders');
const { content } = require('../scripts/phase5-fixture');
const { loadConfig } = require('../backend/config');
const { standards } = require('../scripts/phase7-fixture');

test('migration 005 upgrades and backfills a Phase 7 database once', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cityhealth-phase7-upgrade-'));
  const filename = join(directory, 'synthetic.sqlite');
  try {
    const legacy = new DatabaseSync(filename);
    try {
      const migrations = join(__dirname, '../backend/db/migrations');
      for (const file of readdirSync(migrations).sort().slice(0, 4)) legacy.exec(readFileSync(join(migrations, file), 'utf8'));
      legacy.exec(`
        INSERT INTO users(id,username,display_name,role,password_hash,created_at) VALUES
          ('p','p','Synthetic patient','patient','test',1),('d','d','Synthetic doctor','doctor','test',1);
        INSERT INTO patients(user_id,mrn) VALUES('p','fixture-mrn');
        INSERT INTO specialties(id,name) VALUES('spec','Synthetic specialty');
        INSERT INTO doctors(user_id,specialty_id) VALUES('d','spec');
        INSERT INTO availability(id,doctor_id,starts_at,ends_at) VALUES('slot','d',1800000000000,1800001800000);
        INSERT INTO appointments(id,patient_id,doctor_id,slot_id,starts_at,status,created_at,updated_at)
          VALUES('fixture','p','d','slot',1800000000000,'scheduled',1,1);
        INSERT INTO appointment_history(appointment_id,actor_id,action,to_slot,occurred_at)
          VALUES('fixture','p','booked','slot',1);
        PRAGMA user_version=4;
      `);
    } finally { legacy.close(); }
    for (let opening = 0; opening < 2; opening++) {
      const upgraded = openDatabase(filename);
      try {
        assert.equal(upgraded.get('PRAGMA user_version').user_version, 11);
        assert.equal(upgraded.get('SELECT count(*) AS n FROM reminder_revisions WHERE booking_id=? AND active=1', 'fixture').n, 1);
        assert.equal(upgraded.get('SELECT follow_up_from FROM appointments WHERE id=?', 'fixture').follow_up_from, null);
        assert.equal(upgraded.all('PRAGMA foreign_key_check').length, 0);
      } finally { upgraded.close(); }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('booking produces one durable revision and each default timed reminder once', async t => {
  const f = await reminderFixture(t, { env: { CITYHEALTH_REMINDER_WHATSAPP_ENABLED: 'false' } });
  assert.equal(f.store.db.get('SELECT count(*) AS n FROM reminder_revisions').n, 1);
  assert.equal(f.jobs().length, 0);
  f.reminders.tick();
  f.reminders.tick();
  const { startsAt } = f.appointment;
  const jobs = f.jobs();
  assert.deepEqual(jobs.map(({ kind, due_at, channel, status, confirmation_call }) => [confirmation_call ? 'confirmationCall' : kind, due_at, channel, status]), [
    ['voice', startsAt - 30 * minute, 'voice', 'pending'],
    ['join', startsAt - 15 * minute, 'whatsapp', 'pending'],
    ['confirmationCall', f.clock() + minute, 'voice', 'pending'],
  ]);
  assert.equal(new Set(jobs.map(job => job.event_key)).size, 3);
  assert.equal(f.eventFor(f.appointment.id, 'confirmation').state, 'queued');
  assert.equal(f.store.db.get('PRAGMA user_version').user_version, 11);
});

test('confirmation calls wait one minute and keep booking acknowledgment separate from attendance', async t => {
  const f = await reminderFixture(t, { leadMs: 2 * hour, env: {
    CITYHEALTH_REMINDERS_DRY_RUN: 'false', CITYHEALTH_REMINDER_WHATSAPP_ENABLED: 'false',
  } });
  await f.ready();
  f.reminders.tick();
  const job = f.kind('confirmationCall');
  assert.equal(job.due_at, f.clock() + minute);
  f.moveTo(job.due_at - 1);
  f.reminders.tick();
  await f.voice.tick();
  assert.equal(f.calls.length, 0);
  f.moveTo(job.due_at);
  f.reminders.tick();
  f.reminders.tick();
  const call = f.kind('confirmationCall').voice_id;
  assert.ok(call);
  await Promise.all([f.voice.tick(), f.voice.tick()]);
  const [join] = f.calls.filter(entry => entry.url.endsWith('/join'));
  const [dial] = f.calls.filter(entry => entry.body?.action === 'outbound');
  assert.equal(f.calls.filter(entry => entry.body?.action === 'outbound').length, 1);
  assert.match(join.body.properties.llm.system_messages[0].content, /newly committed booking/);
  assert.notEqual(join.body.properties.agent_rtc_uid, dial.body.uid);
  assert.deepEqual(join.body.properties.remote_rtc_uids, [dial.body.uid]);
  assert.notEqual(join.body.properties.token, dial.body.token);
  await f.gateway(call, 'agora_bridge_start');
  assert.equal((await f.tool(call, 'details')).verified, false);
  await f.confirm(call);
  const details = await f.tool(call, 'details');
  assert.equal(details.purpose, 'booking_confirmation');
  assert.equal(details.doctor, f.appointment.doctorName);
  assert.equal(details.consultationType, 'Online consultation');
  assert.equal(details.timeZone, 'UTC');
  await f.tool(call, 'outcome', { outcome: 'confirmed' });
  assert.equal(f.store.db.get('SELECT count(*) n FROM reminder_attendance').n, 0);
  await f.gateway(call, 'call_hangup', { hangup_cause: 'NORMAL_CLEARING' });
  await f.voice.tick();
  f.moveTo(f.kind('voice').due_at);
  f.reminders.tick();
  assert.equal(f.kind('voice').due_at, f.appointment.startsAt - 30 * minute);
  assert.equal(f.kind('voice').status, 'queued');
  assert.notEqual(f.kind('voice').voice_id, call);
});

test('a confirmation call requires current voice consent, and moving a booking cancels its original call', async t => {
  const f = await reminderFixture(t, { env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.verify();
  f.reminders.tick();
  f.moveTo(f.kind('confirmationCall').due_at);
  f.reminders.tick();
  assert.equal(f.kind('confirmationCall').reason, 'voice_ineligible');
  await f.voice.tick();
  assert.equal(f.calls.length, 0);
  await f.accept();
  const booking = await f.newBooking();
  f.reminders.tick();
  f.moveTo(f.kind('confirmationCall', booking.id).due_at);
  f.reminders.tick();
  const queuedId = f.kind('confirmationCall', booking.id).voice_id;
  assert.ok(queuedId);
  await f.newBooking(booking.id, hour);
  f.reminders.tick();
  assert.equal(f.item(queuedId).status, 'cancelled');
  assert.equal(f.jobs(booking.id).filter(job => job.confirmation_call).length, 1);
  await f.voice.tick();
  assert.equal(f.calls.length, 0);
});

test('a queued standard WhatsApp reminder stays held when the optional policy is switched off', async t => {
  const f = await reminderFixture(t, { env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.verify();
  f.reminders.tick();
  f.moveTo(f.kind('reminder').due_at);
  f.reminders.tick();
  const item = f.eventFor(f.appointment.id, 'reminder');
  assert.equal(item.state, 'queued');
  f.config.reminders.standardWhatsApp = false;
  await f.wa.tick();
  assert.equal(f.sends.some(send => send.template.name === 'cityhealth_appointment_reminder'), false);
  assert.equal(f.eventFor(f.appointment.id, 'reminder').attempt_count, 0);
  assert.equal(f.eventFor(f.appointment.id, 'reminder').id, item.id);
});

test('migration 010 moves an unsent two-hour reminder without backfilling a confirmation call', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cityhealth-revised-voice-migration-'));
  const filename = join(directory, 'synthetic.sqlite');
  const f = await reminderFixture(t, { filename, env: { CITYHEALTH_REMINDER_VOICE_MINUTES_BEFORE: '120' } });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  f.reminders.tick();
  const reminder = f.kind('voice');
  const confirmation = f.kind('confirmationCall');
  f.store.db.run('DELETE FROM reminder_jobs WHERE id=?', confirmation.id);
  f.store.db.run('ALTER TABLE reminder_jobs DROP COLUMN confirmation_call');
  f.store.db.run('ALTER TABLE outbound_voice_calls DROP COLUMN confirmation_call');
  f.store.db.run('ALTER TABLE outbound_voice_calls DROP COLUMN demo_window_start');
  for (const column of ['callback_free', 'provider_accepted_at', 'pstn_verified_at', 'pstn_expired_unverified_at']) {
    f.store.db.run('ALTER TABLE outbound_voice_attempts DROP COLUMN ' + column);
  }
  f.store.db.run('PRAGMA user_version=9');
  const upgraded = openDatabase(filename);
  try {
    const job = upgraded.get('SELECT * FROM reminder_jobs WHERE id=?', reminder.id);
    assert.equal(job.event_key, reminder.event_key);
    assert.equal(job.offset_minutes, 30);
    assert.equal(job.due_at, f.appointment.startsAt - 30 * minute);
    assert.equal(job.expires_at, f.appointment.startsAt - 15 * minute);
    assert.equal(upgraded.get('SELECT count(*) n FROM reminder_jobs WHERE confirmation_call=1').n, 0);
    assert.equal(upgraded.all('PRAGMA foreign_key_check').length, 0);
  } finally { upgraded.close(); }
});

test('bounded isolated PSTN acceptance checks consent, bridge identity and shared attempt cap', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'cityhealth-pstn-acceptance-'));
  const outbox = join(directory, 'codes');
  mkdirSync(outbox, { mode: 0o700 });
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'synthetic-mobile.sqlite');
  const recipient = '+12025550255';
  const starts = Date.UTC(2030, 3, 1, 16);
  const from = starts - 40 * minute + 1;
  const origin = 'https://cityhealth.agoraaidemo.in';
  const pathSecret = 'e'.repeat(64);
  const env = {
    PORT: '3002', CITYHEALTH_DATABASE_PATH: filename, CITYHEALTH_MOBILE_VERIFICATION: 'demo',
    CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX: outbox, CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: recipient,
    CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS: recipient, CITYHEALTH_WHATSAPP_ENABLED: 'false',
    CITYHEALTH_WHATSAPP_DRY_RUN: 'true', CITYHEALTH_SCRIBE_ENABLED: 'false',
    CITYHEALTH_REMINDER_WHATSAPP_ENABLED: 'false', CITYHEALTH_REMINDERS_DRY_RUN: 'false',
    CITYHEALTH_DEV_PSTN_FROM: new Date(from).toISOString(), CITYHEALTH_DEV_PSTN_KIND: 'confirmation',
    CITYHEALTH_DEV_PSTN_SAME_ORIGIN: 'true', CITYHEALTH_DEV_PSTN_GATEWAY_PATH_SECRET: pathSecret,
    CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN: origin,
    CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL: origin + '/pstn/' + pathSecret,
  };
  assert.throws(() => loadConfig({ ...env, NODE_ENV: 'production' }), /unavailable in production/);
  const f = await reminderFixture(t, { filename, env, starts, leadMs: 40 * minute, recipient });
  const testConfig = { ...standards, ...env, CITYHEALTH_REMINDERS_ENABLED: 'true', CITYHEALTH_WHATSAPP_DATA_KEY: 'd'.repeat(64),
    AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32), OPENAI_API_KEY: 'synthetic' };
  assert.throws(() => loadConfig({ ...testConfig, PORT: '3000' }), /isolated demo/);
  assert.throws(() => loadConfig({ ...testConfig, CITYHEALTH_DEV_PSTN_FROM: '' }), /isolated demo/);
  assert.throws(() => loadConfig({ ...testConfig, CITYHEALTH_DEV_PSTN_SAME_ORIGIN: 'false' }), /Incomplete outbound voice/);
  assert.throws(() => loadConfig({ ...testConfig, CITYHEALTH_OUTBOUND_VOICE_GATEWAY_RELAY_SECRET: pathSecret }), /distinct credentials/);
  assert.throws(() => loadConfig({ ...testConfig, CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL: origin + '/pstn/' + 'f'.repeat(64) }), /distinct credentials/);
  const staged = loadConfig({ ...testConfig, CITYHEALTH_DEV_PSTN_FROM: '', CITYHEALTH_OUTBOUND_VOICE_ENABLED: 'false',
    CITYHEALTH_REMINDERS_ENABLED: 'false' });
  assert.equal(staged.outboundVoice.enabled, false);
  assert.equal(staged.outboundVoice.demoWindow, undefined);
  assert.throws(() => loadConfig({ ...testConfig, CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS: '+12025550256' }), /exact test recipient/);
  const policies = await f.request('/auth/mobile', null);
  const password = 'Synthetic PSTN test password';
  async function register(mobile) {
    await f.request('/auth/register', null, { name: 'Synthetic PSTN patient', mobile, password,
      confirmPassword: password, terms: true, termsVersion: policies.termsVersion }, 201);
    return f.request('/auth/login', null, { username: mobile, password });
  }
  let cookie = await register(recipient);
  const other = await register('+12025550155');
  const consent = { channel: 'voice', optedIn: true, policy: policies.voicePolicy, language: 'en-IN' };
  await f.request('/patients/me/contact/consent', other, consent, 409);
  async function book(offset) {
    const at = starts + offset;
    f.store.appointments.addSlots(null, f.actors.doctor, [at]);
    const [slot] = f.store.appointments.available(f.actors.doctor, at, at + 1);
    return (await f.request('/appointments', cookie, { slotId: slot.id }, 201)).appointment;
  }
  const old = await book(30 * minute);
  f.moveTo(from);
  const noConsent = await book(hour);
  f.reminders.tick();
  f.moveTo(f.kind('confirmationCall', noConsent.id).due_at);
  f.reminders.tick();
  assert.equal(f.kind('confirmationCall', old.id).reason, 'voice_ineligible');
  assert.equal(f.kind('confirmationCall', noConsent.id).reason, 'voice_ineligible');
  assert.equal(f.calls.length, 0);
  await f.request('/patients/me/contact/consent', cookie, consent);
  const first = await book(90 * minute);
  const second = await book(120 * minute);
  f.reminders.tick();
  f.moveTo(f.kind('confirmationCall', first.id).due_at);
  f.reminders.tick();
  const id = f.kind('confirmationCall', first.id).voice_id;
  await f.voice.tick();
  const submissions = f.calls.filter(call => call.body?.action === 'outbound');
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].body.webhook_url, origin + '/pstn/' + pathSecret);
  await f.gateway(id, 'agora_bridge_start', { uid: '' });
  await f.tool(id, 'details', {}, 409);
  await f.gateway(id, 'agora_bridge_start', { channel: 'astrovani-private' }, 400, undefined, true);
  await f.gateway(id, 'agora_bridge_start', { callid: 'unrelated-astrovani-call' }, 404, undefined, true);
  await f.gateway(id, 'agora_bridge_start', { timestamp: Math.floor(f.clock() / 1000) - 20 }, 409, undefined, true);
  await f.gateway(id, 'agora_bridge_start', {}, 200, undefined, true);
  const agentJoin = f.calls.find(call => call.url.endsWith('/join'));
  assert.deepEqual(agentJoin.body.properties.llm.tools.map(tool => tool.server.url), [
    origin + '/webhooks/outbound-voice/details', origin + '/webhooks/outbound-voice/outcome',
  ]);
  await f.gateway(id, 'call_ringing', {}, 409, undefined, true);
  const recordedEvents = f.store.db.get("SELECT count(*) AS n FROM outbound_voice_states WHERE state='agora_bridge_start'").n;
  await f.gateway(id, 'agora_bridge_start', { timestamp: Math.floor(f.clock() / 1000) + 1 }, 200, undefined, true);
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM outbound_voice_states WHERE state='agora_bridge_start'").n, recordedEvents);
  assert.equal((await f.tool(id, 'details')).verified, true);
  await f.tool(id, 'outcome', { outcome: 'confirmed' });
  await f.gateway(id, 'call_hangup', { hangup_cause: 'NORMAL_CLEARING' });
  assert.equal(f.store.db.get('SELECT count(*) n FROM reminder_attendance').n, 0);
  await f.voice.tick();
  f.advance(6000);
  await f.voice.tick();
  assert.equal(f.item(f.kind('confirmationCall', second.id).voice_id).status, 'cancelled');
  assert.equal(f.calls.filter(call => call.body?.action === 'outbound').length, 1);
  f.moveTo(f.config.outboundVoice.demoWindow.until);
  assert.equal(f.reminders.bookingStatus(first.id, first.patientId).find(job => job.kind === 'voice').state, 'suppressed');

  const reminderFrom = starts + 95 * minute;
  f.moveTo(reminderFrom);
  f.config.outboundVoice.demoWindow = { ...f.config.outboundVoice.demoWindow, from: reminderFrom,
    until: reminderFrom + 40 * minute, kind: 'reminder' };
  f.store.db.run('INSERT INTO audit_events(event,subject_id,occurred_at) VALUES(?,?,?)',
    'pstn_demo_window_opened', String(reminderFrom), reminderFrom);
  cookie = await f.request('/auth/login', null, { username: recipient, password });
  const reminderBooking = await book(150 * minute);
  f.reminders.tick();
  f.moveTo(f.kind('confirmationCall', reminderBooking.id).due_at);
  f.reminders.tick();
  assert.equal(f.kind('confirmationCall', reminderBooking.id).reason, 'voice_ineligible');
  const reminderDue = f.kind('voice', reminderBooking.id).due_at;
  f.moveTo(reminderDue + 2 * minute);
  f.reminders.tick();
  const reminderId = f.kind('voice', reminderBooking.id).voice_id;
  await f.voice.tick();
  await f.gateway(reminderId, 'agora_bridge_start');
  const details = await f.tool(reminderId, 'details');
  assert.equal(details.minutesRemaining, 28);
  assert.equal(details.purpose, 'appointment_reminder');
  await f.gateway(reminderId, 'call_hangup', { hangup_cause: 'NO_ANSWER' });
  assert.equal(f.item(reminderId).status, 'no_answer');
  assert.equal(f.store.db.get('SELECT count(*) n FROM outbound_voice_attempts WHERE call_id=?', reminderId).n, 1);
});

test('configurable offsets are ordered and remain duration-based across daylight saving shifts', async t => {
  const f = await reminderFixture(t, { starts: Date.UTC(2030, 2, 10, 16), leadMs: 40 * hour, env: {
    CITYHEALTH_REMINDER_WHATSAPP_HOURS_BEFORE: '30', CITYHEALTH_REMINDER_VOICE_MINUTES_BEFORE: '180',
    CITYHEALTH_REMINDER_JOIN_MINUTES_BEFORE: '22',
  } });
  f.reminders.tick();
  assert.deepEqual(f.jobs().filter(job => !job.confirmation_call).map(job => f.appointment.startsAt - job.due_at), [30 * hour, 3 * hour, 22 * minute]);
  assert.throws(() => reminderConfig({ CITYHEALTH_REMINDER_JOIN_MINUTES_BEFORE: '90', CITYHEALTH_REMINDER_VOICE_MINUTES_BEFORE: '60' }));
  assert.equal(reminderConfig({ CITYHEALTH_REMINDER_VOICE_HOURS_BEFORE: '2' }).offsets.voice, 30);
  assert.equal(reminderConfig({}).standardWhatsApp, false);
  const spring = Date.UTC(2026, 2, 8, 6, 30);
  assert.equal(callingWindow(spring, 'America/New_York', 2, 4), Date.UTC(2026, 2, 8, 7));
  const fall = Date.UTC(2026, 10, 1, 6, 15);
  assert.equal(callingWindow(fall, 'America/New_York', 1, 2), fall);
  assert.equal(zoneName('No/Such_Zone'), null);
});

test('short-notice bookings suppress elapsed reminders but can still use a timely join notice', async t => {
  const f = await reminderFixture(t, { leadMs: 10 * minute });
  await f.ready();
  f.reminders.tick();
  assert.deepEqual(f.jobs().map(job => [job.kind, job.status]), [
    ['reminder','expired'], ['voice','expired'], ['join','dry_run'], ['voice','pending'],
  ]);
  assert.equal(f.kind('join').due_at, f.clock());
  assert.equal(f.kind('join').expires_at, f.appointment.startsAt - 5 * minute);
  assert.equal(f.sends.length + f.calls.length, 0);
  const late = await reminderFixture(t, { leadMs: 4 * minute });
  late.reminders.tick();
  assert.ok(late.jobs().every(job => job.status === 'expired'));
});

test('reschedule invalidates the old revision, recomputes the schedule, and cancellation preserves direct notification events', async t => {
  const f = await reminderFixture(t);
  f.reminders.tick();
  const old = f.jobs();
  const moved = await f.newBooking(f.appointment.id);
  assert.equal(moved.id, f.appointment.id);
  assert.ok(f.jobs().every(job => job.status === 'obsolete'));
  f.reminders.tick();
  assert.deepEqual(f.jobs().slice(old.length).map(job => job.due_at - old.find(item => item.kind === job.kind).due_at), [30 * minute,30 * minute,30 * minute]);
  await f.request(f.base + '/cancel', f.cookies.patient, {});
  assert.ok(f.jobs().every(job => job.status === 'obsolete'));
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM whatsapp_events WHERE kind='rescheduled'").n, 1);
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM whatsapp_events WHERE kind='cancelled'").n, 1);
});

test('abandoned job leases recover only after expiry and the logical job cannot dispatch twice', async t => {
  const f = await reminderFixture(t, { leadMs: 24 * hour + minute });
  await f.ready();
  const first = reminderRepository(f.store.db, f.clock, f.config.reminders);
  first.begin();
  const dueAt = f.kind('reminder').due_at;
  f.moveTo(dueAt);
  const lease = first.claim();
  assert.equal(lease.id, f.kind('reminder').id);
  assert.equal(f.reminders.tick().processed, 0);
  assert.equal(f.kind('reminder').status, 'leased');
  f.advance(f.config.reminders.leaseMs + 1);
  f.reminders.tick();
  f.reminders.tick();
  assert.equal(f.kind('reminder').status, 'dry_run');
  assert.equal(f.kind('reminder').attempts, 2);
});

test('a failed queue write rolls back atomically and hits the bounded poison-job limit', async t => {
  const f = await reminderFixture(t, { leadMs: 24 * hour + minute, env: {
    CITYHEALTH_REMINDERS_DRY_RUN: 'false', CITYHEALTH_REMINDER_MAX_ATTEMPTS: '2',
  } });
  await f.ready();
  f.reminders.tick();
  f.moveTo(f.kind('reminder').due_at);
  f.store.db.run(`CREATE TRIGGER synthetic_poison BEFORE INSERT ON whatsapp_events WHEN NEW.event_key LIKE 'reminder:%p8:%'
    BEGIN SELECT raise(ABORT,'mock queue error'); END;`);
  f.reminders.tick();
  assert.equal(f.kind('reminder').status, 'pending');
  assert.equal(f.kind('reminder').reason, 'dispatch_retry');
  assert.equal(f.eventFor(f.appointment.id, 'reminder'), undefined);
  f.moveTo(f.kind('reminder').next_at);
  f.reminders.tick();
  assert.equal(f.kind('reminder').status, 'failed');
  assert.equal(f.kind('reminder').attempts, 2);
  assert.equal(f.eventFor(f.appointment.id, 'reminder'), undefined);
});

test('an invalidated provider queue entry cannot send even after a reminder was handed off', async t => {
  const f = await reminderFixture(t, { leadMs: 24 * hour + minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.ready();
  f.reminders.tick();
  f.moveTo(f.kind('reminder').due_at);
  f.reminders.tick();
  assert.equal(f.kind('reminder').status, 'queued');
  await f.request(f.base + '/cancel', f.cookies.patient, {});
  await f.wa.tick();
  assert.equal(f.sends.some(body => body.template.name === 'cityhealth_appointment_reminder'), false);
  assert.equal(f.kind('reminder').status, 'obsolete');
});

test('unverified numbers and a consent withdrawal before delivery block WhatsApp', async t => {
  const f = await reminderFixture(t, { leadMs: 24 * hour + minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.optIn();
  f.reminders.tick();
  f.moveTo(f.kind('reminder').due_at);
  f.reminders.tick();
  assert.equal(f.kind('reminder').reason, 'verified_consent_required');
  const next = await reminderFixture(t, { leadMs: 24 * hour + minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await next.ready();
  next.reminders.tick();
  next.moveTo(next.kind('reminder').due_at);
  next.reminders.tick();
  await next.profile({ optedIn: false });
  await next.wa.tick();
  assert.equal(next.sends.length, 0);
  assert.equal(next.eventFor(next.appointment.id, 'reminder').reason, 'withdrawn');
});

test('an authenticated dashboard confirmation suppresses even a queued voice call and leaves consultation state intact', async t => {
  const f = await reminderFixture(t, { leadMs: 2 * hour + minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.ready();
  f.reminders.tick();
  f.moveTo(f.kind('voice').due_at);
  f.reminders.tick();
  const call = f.kind('voice').voice_id;
  assert.ok(call);
  await f.signIn('patient', 'otherPatient', 'doctor');
  await f.attendance(f.appointment.id, 'otherPatient', 404);
  await f.attendance(f.appointment.id, 'doctor', 403);
  const result = await f.attendance();
  await f.attendance();
  assert.equal(result.attendance.sources, 'dashboard');
  await f.voice.tick();
  assert.equal(f.item(call).status, 'cancelled');
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.appointments.find(f.appointment.id).status, 'scheduled');
});

test('validated WhatsApp attendance is revision-bound and suppresses the redundant voice reminder', async t => {
  const f = await reminderFixture(t, { env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.ready();
  const booked = await f.newBooking();
  await f.wa.tick();
  const message = f.sends.find(body => body.template.name === 'cityhealth_appointment_confirmation');
  const button = message.template.components.find(part => part.sub_type === 'quick_reply');
  assert.ok(button);
  await f.webhook({ message: { from: message.to.slice(1), id: 'wamid.synthetic-response', type: 'button',
    context: { id: 'wamid.1' }, button: { payload: button.parameters[0].payload } } });
  const rev = f.store.db.get('SELECT revision FROM reminder_revisions WHERE booking_id=? AND active=1', booked.id);
  assert.equal(f.store.db.get('SELECT source FROM reminder_attendance WHERE revision=?', rev.revision).source, 'whatsapp');
  f.reminders.tick();
  f.moveTo(f.kind('voice', booked.id).due_at);
  f.reminders.tick();
  assert.equal(f.kind('voice', booked.id).reason, 'attendance_confirmed');
  assert.equal(f.calls.length, 0);
});

test('the scheduler honors patient-local quiet hours and independently disabled providers', async t => {
  const f = await reminderFixture(t, { leadMs: 2 * hour + minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.ready();
  const zone = await f.patient('/time-zone', { timeZone: 'America/Los_Angeles' });
  assert.equal(zone.timeZone, 'America/Los_Angeles');
  await f.patient('/time-zone', { timeZone: 'Invalid/Zone' }, 400);
  f.reminders.tick();
  f.moveTo(f.kind('voice').due_at);
  f.reminders.tick();
  assert.equal(f.kind('voice').reason, 'quiet_hours');
  assert.equal(f.calls.length, 0);

  const off = await reminderFixture(t, { leadMs: 24 * hour + minute, env: { CITYHEALTH_WHATSAPP_ENABLED: 'false' } });
  off.reminders.tick();
  off.moveTo(off.kind('reminder').due_at);
  off.reminders.tick();
  assert.equal(off.kind('reminder').reason, 'provider_disabled');
});

test('a follow-up must be confirmed against an owned completed appointment and replaces the normal initial reminder', async t => {
  const f = await reminderFixture(t, { leadMs: minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await f.ready();
  await f.activate();
  await f.complete();
  const from = f.appointment.startsAt + 25 * hour;
  f.store.appointments.addSlots(null, f.actors.doctor, [from, from + hour]);
  const slots = f.store.appointments.available(f.actors.doctor, from, from + 2 * hour);
  await f.request('/appointments', f.cookies.otherPatient, { slotId: slots[0].id, followUpFor: f.appointment.id }, 404);
  const { appointment } = await f.request('/appointments', f.cookies.patient, { slotId: slots[0].id, followUpFor: f.appointment.id }, 201);
  assert.equal(appointment.followUpFor, f.appointment.id);
  await f.request('/appointments', f.cookies.patient, { slotId: slots[1].id, followUpFor: f.appointment.id }, 409);
  f.reminders.tick();
  assert.deepEqual(f.jobs(appointment.id).map(item => item.confirmation_call ? 'confirmationCall' : item.kind),
    ['followup','voice','join','confirmationCall']);
  f.moveTo(f.kind('followup', appointment.id).due_at);
  f.reminders.tick();
  await f.wa.tick();
  assert.ok(f.sends.some(body => body.template.name === 'cityhealth_followup_reminder'));
});

test('approved summary still uses the original outbox and remains independent of scheduler dry run', async t => {
  const f = await reminderFixture(t, { leadMs: minute });
  await f.ready();
  await f.activate();
  await f.complete();
  await f.doc('doctor', '/revisions', { version: 0, note: { ...content, chiefComplaint: 'Synthetic secret note' }, flags: [] });
  assert.equal(f.eventFor(f.appointment.id, 'summary'), undefined);
  await f.doc('doctor', '/approve', { version: 1, confirmed: true }, 204);
  f.reminders.tick();
  await f.wa.tick();
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM whatsapp_events WHERE kind='summary'").n, 1);
  const send = f.sends.find(item => item.template.name === 'cityhealth_consultation_summary');
  assert.ok(send);
  assert.doesNotMatch(JSON.stringify(send), /Synthetic secret note|MRN/);
});

test('WhatsApp and voice worker hand-offs use their original provider adapters with no duplicate dispatch', async t => {
  const wa = await reminderFixture(t, { leadMs: 24 * hour + minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await wa.ready();
  wa.reminders.tick();
  wa.moveTo(wa.kind('reminder').due_at);
  wa.reminders.tick();
  wa.reminders.tick();
  await wa.wa.tick();
  await wa.wa.tick();
  assert.equal(wa.sends.filter(body => body.template.name === 'cityhealth_appointment_reminder').length, 1);
  assert.equal(wa.eventFor(wa.appointment.id, 'reminder').state, 'accepted');
  assert.equal(wa.kind('reminder').delivery_state, 'accepted');
  wa.store.db.run('DELETE FROM whatsapp_events WHERE id=?', wa.kind('reminder').whatsapp_id);
  assert.equal(wa.kind('reminder').whatsapp_id, null);
  assert.equal(wa.kind('reminder').delivery_state, 'accepted');

  const v = await reminderFixture(t, { leadMs: 2 * hour + minute, env: { CITYHEALTH_REMINDERS_DRY_RUN: 'false' } });
  await v.ready();
  v.reminders.tick();
  v.moveTo(v.kind('voice').due_at);
  v.reminders.tick();
  v.reminders.tick();
  const id = v.kind('voice').voice_id;
  await Promise.all([v.voice.tick(), v.voice.tick()]);
  assert.equal(v.calls.filter(call => call.body?.action === 'outbound').length, 1);
  await v.gateway(id, 'agora_bridge_start');
  await v.signIn('patient');
  await v.confirm(id);
  await v.tool(id, 'outcome', { outcome: 'confirmed' });
  assert.equal(v.store.db.get('SELECT source FROM reminder_attendance').source, 'voice');
});

test('disabled, paused, preview and rate-limited admin routes cannot trigger provider calls', async t => {
  const off = await reminderFixture(t, { env: { CITYHEALTH_REMINDERS_ENABLED: 'false' } });
  assert.equal((await off.admin()).available, false);
  await off.admin('/pause', { paused: false }, 409);
  off.reminders.tick();
  assert.equal(off.jobs().length, 0);

  const f = await reminderFixture(t, { leadMs: 24 * hour + minute / 2 });
  await f.ready();
  await f.admin('', undefined, 403, 'patient');
  await f.admin('/reconcile', {});
  f.moveTo(f.kind('reminder').due_at);
  const preview = await f.admin('/preview', {});
  assert.equal(preview.counts.eligible, 1);
  assert.equal(f.kind('reminder').attempts, 0);
  await f.admin('/pause', { paused: true });
  assert.equal((await f.admin('/reconcile', {})).processed, 0);
  await f.admin('/pause', { paused: false });
  assert.equal((await f.admin('/reconcile', {})).processed, 1);
  assert.equal(f.kind('reminder').status, 'dry_run');
  for (let i = 0; i < 6; i++) await f.admin('/preview', {});
  await f.admin('/preview', {}, 429);
  assert.equal(f.calls.length + f.sends.length, 0);
});

test('expired jobs do not replay as a backlog after the scheduler was disabled or offline', async t => {
  const f = await reminderFixture(t, { leadMs: 24 * hour + minute });
  await f.ready();
  f.reminders.tick();
  f.moveTo(f.kind('reminder').expires_at + 1);
  f.reminders.tick();
  assert.equal(f.kind('reminder').status, 'expired');
  assert.equal(f.eventFor(f.appointment.id, 'reminder'), undefined);
  assert.equal(f.calls.length + f.sends.length, 0);
});

test('reviewed scheduled and summary templates send at their own triggers with signed patient history', async t => {
  const reviewed = require('../.env.whatsapp-template-review.json').templates;
  const names = ['appointment_reminder','consultation_join','consultation_summary','followup_reminder'];
  const extraTemplates = Object.fromEntries(names.map(name => ['cityhealth_'+name,reviewed['cityhealth_'+name].definition]));
  const language = Object.fromEntries(names.map(name => ['VOBIZ_TEMPLATE_'+name.toUpperCase()+'_LANGUAGE','en']));
  const f = await reminderFixture(t,{extraTemplates,env:{...language,CITYHEALTH_REMINDERS_DRY_RUN:'false'}});
  const {registry,phone}=require('../scripts/phase6-fixture');
  f.setRegistry(registry('approved',extraTemplates).map(row=>({...row,language:'en'})));
  await f.verify();
  const count = name => f.sends.filter(payload=>payload.template.name==='cityhealth_'+name).length;
  async function verifySend(name, id, values) {
    const index=f.sends.findIndex(payload=>payload.template.name==='cityhealth_'+name);
    assert.ok(index>=0);
    const payload=f.sends[index];
    assert.equal(payload.to,phone);
    assert.ok(!Object.hasOwn(payload,'waba_id')&&!Object.hasOwn(payload.template,'category'));
    assert.deepEqual(payload.template.language,{code:'en'});
    assert.deepEqual(payload.template.components,[{type:'body',parameters:values.map(text=>({type:'text',text}))}]);
    assert.doesNotMatch(JSON.stringify(payload),/fixture-private-clinical|MRN-/);
    const kind={appointment_reminder:'reminder',consultation_join:'join',consultation_summary:'summary',followup_reminder:'followup'}[name];
    const event = f.eventFor(id,kind);
    assert.equal(event.state,'accepted');
    assert.equal(event.attempt_count,1);
    assert.equal(event.provider_id,'vobiz-'+(index+1));
    for(const status of ['sent','delivered','read']) {
      assert.equal(await f.webhook({status:{id:event.meta_id,status}}),200);
    }
    await f.signIn('patient');
    const dashboard=await f.profile();
    assert.ok(dashboard.messages.some(row=>row.bookingId===id&&row.kind===kind&&row.state==='read'));
    await f.wa.tick();
    assert.equal(count(name),1);
  }
  const appointment=f.appointment;
  const common=[appointment.patientName,appointment.id,appointment.doctorName];
  const date=['1 Apr 2030','21:30 GMT+5:30'];
  const online='Online consultation';
  const link=f.config.whatsapp.dashboardUrl;
  f.reminders.tick();
  for(const [kind,name,lead,values] of [
    ['reminder','appointment_reminder',24*hour,[...common,...date,online]],
    ['join','consultation_join',15*minute,[...common,...date,link]],
  ]) {
    assert.equal(f.kind(kind).due_at,appointment.startsAt-lead);
    f.moveTo(f.kind(kind).due_at-1);
    f.reminders.tick();
    await f.wa.tick();
    assert.equal(count(name),0);
    f.moveTo(f.kind(kind).due_at);
    f.reminders.tick();
    assert.equal(count(name),0);
    await f.wa.tick();
    await verifySend(name,appointment.id,values);
  }
  f.moveTo(appointment.startsAt);
  await f.signIn('patient','doctor');
  await f.activate();
  await f.complete();
  await f.doc('doctor','/revisions',{version:0,note:{...content,chiefComplaint:'fixture-private-clinical'},flags:[]});
  await f.wa.tick();
  assert.equal(count('consultation_summary'),0);
  await f.doc('doctor','/approve',{version:1,confirmed:true},204);
  const {reference}=f.store.db.get('SELECT reference FROM consultations WHERE appointment_id=?',appointment.id);
  await f.wa.tick();
  await verifySend('consultation_summary',appointment.id,[...common,date[0],reference,link]);
  const at=appointment.startsAt+25*hour;
  f.store.appointments.addSlots(null,f.actors.doctor,[at]);
  const [slot]=f.store.appointments.available(f.actors.doctor,at,at+1);
  const followup=(await f.request('/appointments',f.cookies.patient,{slotId:slot.id,followUpFor:appointment.id},201)).appointment;
  f.reminders.tick();
  const job=f.kind('followup',followup.id);
  assert.equal(job.due_at,at-24*hour);
  f.moveTo(job.due_at-1);
  f.reminders.tick();
  await f.wa.tick();
  assert.equal(count('followup_reminder'),0);
  f.moveTo(job.due_at);
  f.reminders.tick();
  await f.wa.tick();
  await verifySend('followup_reminder',followup.id,[followup.patientName,followup.id,followup.doctorName,
    '2 Apr 2030','22:30 GMT+5:30',online,date[0]]);
});
