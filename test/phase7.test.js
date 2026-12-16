'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { voiceFixture, standards, caller } = require('../scripts/phase7-fixture');
const { loadConfig } = require('../backend/config');

test('outbound configuration is off by default and validates transport, destination limits and live gateway entitlement', () => {
  assert.equal(loadConfig({}).outboundVoice.enabled, false);
  assert.throws(() => loadConfig({ CITYHEALTH_OUTBOUND_VOICE_ENABLED: 'true' }), /Incomplete outbound/);
  assert.throws(() => loadConfig({ VOBIZ_SIP_TRANSPORT: 'http' }), /SIP transport/);
  assert.throws(() => loadConfig({ CITYHEALTH_OUTBOUND_VOICE_COUNTRY_PREFIXES: '+*' }), /destination/);
  assert.throws(() => loadConfig({ AGORA_PSTN_ENDPOINT: 'https://other.example' }), /Unsupported Agora/);
  assert.throws(() => loadConfig({ ...standards, VOBIZ_SIP_PASSWORD: 'separator;injected=1' }), /Incomplete outbound/);
  assert.throws(() => loadConfig({ CITYHEALTH_OUTBOUND_VOICE_TIME_ZONE: 'Unsupported' }));
});

test('disabled or stopped voice mode and unverified destinations cannot queue calls', async t => {
  const disabled = await voiceFixture(t, { env: { CITYHEALTH_OUTBOUND_VOICE_ENABLED: 'false' } });
  await disabled.verify();
  assert.equal((await disabled.preference()).enabled, false);
  await disabled.accept(409);
  await disabled.preview(503);
  await disabled.voice.tick();
  assert.equal(disabled.calls.length, 0);

  const f = await voiceFixture(t);
  await f.accept(409);
  await f.verify();
  assert.equal((await f.preference()).optedIn, false);
  await f.preview(409);
  await f.accept();
  await f.preview(403, 'doctor');
  await f.preview(403, 'patient');
  const restricted = await fetch(f.origin + '/admin/voice-reminders', { headers: { Cookie: f.cookies.patient }, redirect: 'manual' });
  assert.equal(restricted.status, 302);
  assert.equal(f.calls.length, 0);
});

test('administrator test preview confirmation is scoped, idempotent and dry-run stays offline', async t => {
  const f = await voiceFixture(t, { env: { CITYHEALTH_OUTBOUND_VOICE_DRY_RUN: 'true' } });
  await f.ready();
  const p = await f.preview();
  assert.equal(p.dryRun, true);
  assert.match(p.maskedDestination, /0123$/);
  assert.doesNotMatch(JSON.stringify(p), /12025550123|synthetic-sip|agent_/);
  await f.request(f.admin, f.cookies.administrator, { bookingId: p.bookingId, confirmed: false, confirmation: p.confirmation }, 400);
  await f.request(f.admin, f.cookies.administrator, { bookingId: p.bookingId, confirmed: true, confirmation: 'a'.repeat(64) }, 403);
  const queued = await f.queue();
  const duplicate = await f.queue();
  assert.equal(queued.id, duplicate.id);
  await f.voice.tick();
  const found = await f.request(f.admin + '/' + queued.id, f.cookies.administrator);
  assert.equal(found.status, 'dry_run');
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.db.get('SELECT count(*) AS n FROM outbound_voice_attempts').n, 1);
});

test('outbound agent runs before PSTN dialing with distinct bound RTC tokens and no booking prompt or secrets in browser APIs', async t => {
  const f = await voiceFixture(t);
  const id = await f.launch();
  const [join, status, dial] = f.calls;
  assert.match(join.url, /\/api\/conversational-ai-agent\/v2\/projects\/[^/]+\/join$/);
  assert.equal(status.method, 'GET');
  assert.equal(dial.body.action, 'outbound');
  assert.equal(dial.body.from, caller);
  assert.equal(dial.body.to, '+12025550123');
  assert.equal(dial.body.region, 'AREA_CODE_AS');
  assert.match(dial.body.sip, /sip-trunk\.example:5061;transport=tls;/);
  assert.equal(dial.body.webhook_url, 'https://relay.cityhealth-fixtures.com/voice-events');
  assert.equal(dial.body.prompt, 'false');
  assert.equal(join.body.properties.channel, dial.body.channel);
  assert.equal(join.body.properties.remote_rtc_uids[0], dial.body.uid);
  assert.notEqual(join.body.properties.agent_rtc_uid, dial.body.uid);
  assert.match(join.body.properties.token, /^007/);
  assert.match(dial.body.token, /^007/);
  assert.notEqual(join.body.properties.token, dial.body.token);
  assert.equal(join.body.properties.parameters.opt_out, true);
  assert.equal(JSON.stringify(join.body).includes(f.appointment.doctorName), false);
  assert.equal(f.item(id).status, 'answered');
  assert.equal(f.attempt(id).provider_id, 'synthetic-call-1');
  assert.doesNotMatch(JSON.stringify(await f.preference()), /synthetic-agent|synthetic-call|12025550123|cityhealth-reminder-/);
});

test('gateway callbacks authenticate and cannot regress state or cross channels', async t => {
  const f = await voiceFixture(t);
  const id = await f.launch();
  await f.gateway(id, 'agora_bridge_start', {}, 403, 'Bearer invalid');
  await f.gateway(id, 'agora_bridge_start', { to: '+12025550111' });
  await f.gateway(id, 'agora_bridge_start', { channel: 'wrong' });
  assert.equal(f.item(id).status, 'answered');
  await f.gateway(id, 'agora_bridge_start');
  await f.gateway(id, 'agora_bridge_start');
  await f.gateway(id, 'call_ringing');
  assert.equal(f.item(id).status, 'agent_active');
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM outbound_voice_states WHERE state='agora_bridge_start'").n, 1);
});

test('only the owning patient can verify an active call and the agent can confirm attendance without changing the booking', async t => {
  const f = await voiceFixture(t);
  const id = await f.launch();
  await f.confirm(id, 409);
  await f.gateway(id, 'agora_bridge_start');
  await f.confirm(id, 404, 'otherPatient');
  await f.confirm(id, 403, 'doctor');
  assert.equal((await f.tool(id, 'details')).verified, false);
  await f.tool(id, 'outcome', { outcome: 'confirmed' }, 403);
  await f.confirm(id);
  const details = await f.tool(id, 'details');
  assert.equal(details.doctor, f.appointment.doctorName);
  assert.equal(details.timeZone, 'UTC');
  assert.ok(details.appointment.includes('2030'));
  await f.tool(id, 'outcome', { outcome: 'confirmed' }, 403, 'Bearer invalid');
  await f.tool(id, 'outcome', { outcome: 'confirmed' });
  await f.tool(id, 'outcome', { outcome: 'confirmed' });
  await f.tool(id, 'outcome', { outcome: 'requested_cancellation' }, 409);
  assert.equal(f.store.appointments.find(f.appointment.id).status, 'scheduled');
  assert.equal(f.store.db.get('SELECT count(*) AS n FROM outbound_voice_attendance').n, 1);
  f.advance(6000);
  await f.voice.tick();
  await f.gateway(id, 'call_hangup', { hangup_cause: 'NORMAL_CLEARING' });
  f.advance(6000);
  await f.voice.tick();
  assert.equal(f.item(id).status, 'completed');
  assert.equal(f.item(id).outcome, 'confirmed');
  assert.equal(f.attempt(id).agent_stopped, 1);
  assert.equal(f.sessions.size, 0);
});

for (const outcome of ['requested_reschedule','requested_cancellation','wrong_recipient','voicemail','opted_out']) {
  test('the authorized reminder tool records ' + outcome + ' without changing the booking', async t => {
    const f = await voiceFixture(t);
    const id = await f.launch();
    await f.gateway(id, 'agora_bridge_start');
    if (outcome.startsWith('requested')) await f.confirm(id);
    await f.tool(id, 'outcome', { outcome });
    assert.equal(f.item(id).outcome, outcome);
    assert.equal(f.store.appointments.find(f.appointment.id).status, 'scheduled');
    assert.equal(f.store.db.get('SELECT count(*) AS n FROM outbound_voice_attendance').n, 0);
    if (outcome === 'opted_out') assert.equal((await f.preference()).optedIn, false);
  });
}

test('quiet hours delay a durable reminder and phone withdrawal suppresses it', async t => {
  const f = await voiceFixture(t, { leadMs: 9 * 3600000 });
  await f.ready();
  await f.preview(409);
  const input = { bookingId: f.appointment.id, dueAt: f.clock(), idempotencyKey: 'scheduled-fixture' };
  const first = f.voice.enqueueReminder(input);
  assert.equal(first.id, f.voice.enqueueReminder(input).id);
  await f.voice.tick();
  assert.equal(f.item(first.id).status, 'queued');
  assert.ok(f.item(first.id).due_at > f.clock());
  await f.preference({ optedIn: false });
  assert.equal(f.item(first.id).status, 'cancelled');
  assert.equal(f.calls.length, 0);
});

test('rescheduling invalidates the queued call and the original slot cannot be dialed', async t => {
  const f = await voiceFixture(t);
  await f.ready();
  const call = f.voice.enqueueReminder({ bookingId: f.appointment.id, dueAt: f.clock() + 1000, idempotencyKey: 'old-slot' });
  await f.newBooking(f.appointment.id);
  assert.equal(f.item(call.id).status, 'cancelled');
  f.advance(2000);
  await f.voice.tick();
  assert.equal(f.calls.length, 0);
});

test('provider failures and lost PSTN responses do not cause a second dial, and late callbacks clean up', async t => {
  const f = await voiceFixture(t, { dial: () => { throw new Error('synthetic timeout'); } });
  const id = await f.launch();
  assert.equal(f.item(id).status, 'unknown');
  await f.restartVoice();
  await f.gateway(id, 'call_answered', { callid: 'synthetic-call-1' });
  f.advance(8000);
  await f.voice.tick();
  assert.equal(f.calls.filter(call => call.body?.action === 'outbound').length, 1);
  assert.equal(f.calls.filter(call => call.body?.action === 'endcall').length, 1);
  assert.equal(f.sessions.size, 0);
  assert.equal(f.attempt(id).pstn_ended, 1);
});

test('an orphaned agent is recovered by channel after restart without placing a PSTN call', async t => {
  const f = await voiceFixture(t, { join: () => { throw new Error('synthetic lost start response'); } });
  const id = await f.launch();
  assert.equal(f.item(id).status, 'failed');
  assert.equal(f.attempt(id).agent_id, null);
  f.advance(25000);
  await f.restartVoice();
  assert.equal(f.calls.some(call => call.body?.action === 'outbound'), false);
  assert.equal(f.calls.some(call => call.url.endsWith('/leave')), true);
  f.advance(8000);
  await f.voice.tick();
  assert.equal(f.attempt(id).agent_stopped, 1);
});

test('a definitive busy signal permits only a bounded retry for eligible scheduled reminders', async t => {
  const f = await voiceFixture(t, { dial: () => Response.json({ success: false, reason: 'Busy' }) });
  await f.ready();
  const call = f.voice.enqueueReminder({ bookingId: f.appointment.id, dueAt: f.clock(), idempotencyKey: 'safe-retry' });
  await f.voice.tick();
  assert.equal(f.item(call.id).status, 'queued');
  f.advance(15000);
  await f.voice.tick();
  f.advance(6000);
  await f.voice.tick();
  f.advance(15 * 60000);
  await f.voice.tick();
  assert.equal(f.item(call.id).status, 'busy');
  assert.equal(f.item(call.id).outcome, 'busy');
  assert.equal(f.calls.filter(request => request.body?.action === 'outbound').length, 2);
});

test('limits prevent duplicate starts across appointments for the same verified destination', async t => {
  const f = await voiceFixture(t);
  await f.ready();
  const second = await f.newBooking();
  const firstCall = await f.queue();
  const next = await f.queue(second.id);
  await Promise.all([f.voice.tick(), f.voice.tick()]);
  assert.equal(f.calls.filter(request => request.body?.action === 'outbound').length, 1);
  assert.equal(f.item(firstCall.id).status, 'answered');
  assert.equal(f.item(next.id).status, 'queued');
});

test('the rolling patient frequency limit and emergency stop suppress new calls', async t => {
  const f = await voiceFixture(t, { env: { CITYHEALTH_OUTBOUND_VOICE_PATIENT_ATTEMPTS_PER_DAY: '1' } });
  const first = await f.launch();
  await f.gateway(first, 'call_hangup', { hangup_cause: 'NORMAL_CLEARING' });
  await f.voice.tick();
  f.advance(6000);
  await f.voice.tick();
  const next = await f.newBooking();
  const suppressed = await f.queue(next.id);
  await f.voice.tick();
  assert.equal(f.item(suppressed.id).status, 'cancelled');
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM outbound_voice_audit WHERE action='frequency_limit'").n, 1);
  const nextBooking = await f.newBooking(null, 3600000);
  const stopped = await f.queue(nextBooking.id);
  f.config.outboundVoice.emergencyStop = true;
  await f.voice.tick();
  assert.equal(f.item(stopped.id).status, 'cancelled');
  assert.equal(f.calls.filter(request => request.body?.action === 'outbound').length, 1);
});

test('documented hangup causes map to no answer, busy and rejected for one-shot operator tests', async t => {
  for (const [cause, result] of [['NO_ANSWER','no_answer'],['USER_BUSY','busy'],['CALL_REJECTED','rejected']]) {
    const f = await voiceFixture(t);
    const id = await f.launch();
    await f.gateway(id, 'call_hangup', { hangup_cause: cause });
    assert.equal(f.item(id).outcome, result);
  }
});
