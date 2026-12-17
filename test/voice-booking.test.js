'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { createApp } = require('../backend/app');
const { loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { hashPassword } = require('../backend/services/auth');

test('voice reviews bind consent to one current slot and return the durable reservation before speech completes',
  { timeout: 20000 }, async t => {
  let now = Date.parse('2026-12-15T08:00:00Z');
  const password = 'synthetic voice test password';
  const hash = await hashPassword(password);
  const config = loadConfig({
    AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32),
    AGORA_CUSTOMER_ID: 'fixture-id', AGORA_CUSTOMER_SECRET: 'fixture-secret',
    OPENAI_API_KEY: 'fixture-openai', MURF_API_KEY: 'fixture-murf', MURF_VOICE_ID: 'fixture-voice',
    ANAM_API_KEY: 'fixture-anam', ANAM_AVATAR_ID: 'fixture-avatar',
  });
  const store = createStore({ clock: () => now });
  for (const [id, role, specialty] of [
    ['patient-a', 'patient'], ['patient-b', 'patient'], ['doctor-a', 'doctor', 'general'],
    ['doctor-b', 'doctor', 'ent'],
  ]) store.accounts.create({ id, username: id, role, specialty, displayName: id, password: hash });
  const at = Date.parse('2026-12-16T08:00:00Z');
  store.appointments.addSlots(null, 'doctor-a', [at, at + 1800000, at + 3600000, at + 5400000]);
  store.appointments.addSlots(null, 'doctor-b', [at + 7200000]);
  const speech = [];
  const updates = [];
  let blockedAnnouncement;
  let releaseAnnouncement;
  const agreed = 'Your appointment is confirmed';
  const transport = async (url, options) => {
    const action = url.split('/').at(-1);
    if (action === 'speak') {
      const { text } = JSON.parse(options.body);
      speech.push(text);
      if (text.startsWith(agreed)) {
        assert.equal(store.db.get('SELECT COUNT(*) AS total FROM appointments WHERE voice_proposal_id IS NOT NULL').total, 1);
        if (blockedAnnouncement) {
          const { started, wait } = blockedAnnouncement;
          blockedAnnouncement = null;
          started();
          await wait;
        }
      }
    }
    if (action === 'update') updates.push(JSON.parse(options.body).properties.llm.system_messages);
    const result = action === 'join' ? { agent_id: 'voice-agent', status: 'RUNNING' } : { status: 'STOPPED' };
    return { ok: true, status: 200, json: async () => result, text: async () => '' };
  };
  const logger = { info() {}, warn() {}, error() {} };
  const server = createApp({ config, store, transport, logger, clock: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    releaseAnnouncement?.();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  const send = (path, cookie, data) => fetch(base + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { ...(cookie && { Cookie: cookie }), ...(data !== undefined &&
      { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  async function login(username) {
    const response = await send('/auth/login', null, { username, password });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie').split(';')[0];
  }
  const patient = await login('patient-a');
  const other = await login('patient-b');
  const token = await send('/token', patient, { flow: 'booking' });
  assert.equal(token.status, 200);
  const { roomId } = await token.json();
  const start = await send('/agent/start', patient, { roomId, timeZone: 'Asia/Calcutta' });
  assert.equal(start.status, 201);
  const slotsA = store.appointments.available('doctor-a', now, at + 86400000);
  const [slotB] = store.appointments.available('doctor-b', now, at + 86400000);
  const review = async (doctorId, slot, availabilityVersion = 1) => {
    const response = await send('/agent/booking-review', patient, {
      roomId, doctorId, slotId: slot.id, startsAt: new Date(slot.startsAt).toISOString(), availabilityVersion,
    });
    assert.equal(response.status, 201);
    return (await response.json()).proposal;
  };
  const confirm = (proposalId, cookie = patient, method = 'voice', command = 'confirm this appointment') =>
    send('/agent/booking-confirm', cookie, { roomId, proposalId, method, command: method === 'button' ? undefined : command });
  const count = () => store.appointments.list({ id: 'patient-a', role: 'patient' }).length;

  const expired = await review('doctor-a', slotsA[0]);
  assert.match(speech.at(-1), /1:30 PM.*UTC \+05:30.*Confirm this appointment/);
  assert.ok(updates.at(-1).some(message => message.content.includes(expired.id)));
  now += 120001;
  assert.equal((await confirm(expired.id)).status, 409);
  const declined = await review('doctor-a', slotsA[0]);
  assert.equal((await confirm(declined.id, null)).status, 401);
  assert.equal((await confirm(declined.id, other)).status, 404);
  assert.equal((await confirm(declined.id, patient, 'voice', 'no, do not confirm this appointment')).status, 400);
  assert.equal((await send('/agent/booking-decline', patient, { roomId, proposalId: declined.id })).status, 200);
  assert.equal((await confirm(declined.id)).status, 409);
  const uncertain = await review('doctor-a', slotsA[0]);
  assert.deepEqual(await (await send('/agent/booking-reconcile', patient, { roomId, proposalId: uncertain.id })).json(),
    { appointment: null });
  assert.equal((await confirm(uncertain.id)).status, 409);

  const former = await review('doctor-a', slotsA[1]);
  const replacement = await review('doctor-b', slotB);
  assert.notEqual(replacement.id, former.id);
  assert.equal((await confirm(former.id)).status, 409);
  assert.equal(store.appointments.list({ id: 'patient-a', role: 'patient' }).length, 0);
  const [winner, conflict] = await Promise.all([
    send('/appointments', other, { slotId: slotB.id }),
    (async () => {
      for (let i = 0; i < 20 && !store.appointments.list({ id: 'patient-b', role: 'patient' }).length; i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      return confirm(replacement.id);
    })(),
  ]);
  assert.equal(winner.status, 201);
  assert.equal(conflict.status, 409);
  assert.match(speech.at(-1), /no longer available/);

  const failure = await review('doctor-a', slotsA[2], 2);
  store.db.run(`CREATE TRIGGER fixture_failure BEFORE INSERT ON consultations
    BEGIN SELECT RAISE(ABORT, 'fixture transaction failed'); END`);
  try {
    assert.equal((await confirm(failure.id)).status, 500);
    assert.equal((await send('/agent/booking-result/' + failure.id, patient)).status, 404);
    assert.equal(count(), 0);
    assert.equal(store.db.get('SELECT count(*) AS total FROM whatsapp_events').total, 1);
    assert.match(speech.at(-1), /could not confirm/);
    assert.equal(speech.filter(text => text.startsWith(agreed)).length, 0);
  } finally {
    store.db.run('DROP TRIGGER fixture_failure');
  }

  const final = await review('doctor-a', slotsA[1], 2);
  const wait = new Promise(resolve => { releaseAnnouncement = resolve; });
  const started = new Promise(resolve => { blockedAnnouncement = { started: resolve, wait }; });
  const original = await confirm(final.id);
  assert.equal(original.status, 200);
  const originalResult = await original.json();
  assert.equal(originalResult.announced, false);
  assert.equal(originalResult.announcementPending, true);
  await started;
  try {
    const duplicate = await confirm(final.id, patient, 'button');
    assert.equal(duplicate.status, 200);
    const { appointment, announced } = await duplicate.json();
    assert.equal(announced, false);
    assert.deepEqual(originalResult.appointment, appointment);
    assert.equal(appointment.startsAt, at + 1800000);
    assert.match(appointment.id, /^CH-[0-9A-F]{18}$/);
    assert.equal(count(), 1);
    assert.equal((await send('/agent/booking-result/' + final.id, other)).status, 404);
    const recovered = await (await send('/agent/booking-result/' + final.id, patient)).json();
    assert.deepEqual(recovered.appointment, appointment);
    assert.equal(recovered.notifications.confirmation, 'not_enabled');
    assert.equal(recovered.notifications.voice.state, 'not_enabled');
    assert.equal(store.db.get("SELECT count(*) AS total FROM whatsapp_events WHERE kind='confirmation' AND appointment_id=?",
      appointment.id).total, 1);
    assert.deepEqual(await (await send('/agent/booking-reconcile', patient, { roomId, proposalId: final.id })).json(),
      { ...recovered, announced: false, announcementPending: true });
  } finally { releaseAnnouncement(); }
  const spoken = speech.filter(text => text.startsWith(agreed));
  assert.equal(spoken.length, 1);
  assert.ok(spoken[0].includes(originalResult.appointment.id.replace('-', ' ').split('').join(' ')));
  assert.equal((await send('/agent/booking-review', patient, {
    roomId, doctorId: 'doctor-a', slotId: slotsA[0].id,
    startsAt: new Date(slotsA[0].startsAt).toISOString(), availabilityVersion: 2,
  })).status, 409);
  assert.equal((await send('/agent/stop', patient, { roomId })).status, 200);
  assert.equal(store.db.get('SELECT COUNT(*) AS total FROM voice_agent_sessions').total, 0);
});
