'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { test, before, after } = require('node:test');
const { AccessToken2, kRtcServiceType } = require('agora-token/src/AccessToken2');
const { createApp } = require('../backend/app');
const { loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { hashPassword } = require('../backend/services/auth');

const syntheticPassword = 'Phase 2 synthetic fixture password';
const newPassword = 'Changed synthetic fixture password';
const date = '2030-01-01';
const starts = Date.parse(date + 'T10:30:00Z');
const halfHour = 1800000;
const appId = '5'.repeat(32);
let now = starts - 13 * 60000;
let store, directory, server, base, config, hashes;
let admin, patient, other, doctor, secondDoctor, firstSlot, alternateSlot, overrunningSlot;
let booking, rescheduled, absentBooking;
const observedLogs = [];

async function request(pathname, cookie, body) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-CityHealth-Request'] = '1';
  }
  const response = await fetch(base + '/api' + pathname, {
    headers, method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = response.status === 204 ? null : await response.json();
  return { status: response.status, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

async function login(username, password = syntheticPassword) {
  const result = await request('/auth/login', null, { username, password });
  assert.equal(result.status, 200);
  return result.cookie;
}

const newUser = (id, role, specialty = undefined) => ({
  id, username: id, role, specialty, displayName: 'Synthetic ' + id, password: hashes,
});
function grantClaims(grant) {
  const decoded = new AccessToken2();
  decoded.from_string(grant.token);
  assert.deepEqual(Object.keys(decoded.services), [String(kRtcServiceType)]);
  const service = decoded.services[kRtcServiceType];
  return { channel: service.__channel_name.toString(), uid: Number(service.__uid.toString()), seconds: decoded.expire };
}

before(async () => {
  hashes = await hashPassword(syntheticPassword);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-phase-two-'));
  store = createStore({ filename: path.join(directory, 'clinic.sqlite'), clock: () => now });
  for (const [id, role, specialty] of [
    ['admin', 'administrator'], ['patient-a', 'patient'], ['patient-b', 'patient'],
    ['doctor-a', 'doctor', 'general'], ['doctor-b', 'doctor', 'ent'],
  ]) store.accounts.create(newUser(id, role, specialty));
  store.appointments.addSlots('admin', 'doctor-a', [starts, starts + halfHour, starts + halfHour * 2]);
  store.appointments.addSlots('admin', 'doctor-b', [starts, starts + halfHour, starts + 2 * halfHour]);
  config = loadConfig({ AGORA_APP_ID: appId, AGORA_APP_CERTIFICATE: '6'.repeat(32) });
  const logger = { error: value => observedLogs.push(value), warn: value => observedLogs.push(value) };
  server = createApp({ config, store, logger, clock: () => now }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  [admin, patient, other, doctor, secondDoctor] = await Promise.all([
    login('admin'), login('patient-a'), login('patient-b'), login('doctor-a'),
  ]).then(async values => [...values, await login('doctor-b')]);
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  store?.close();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

test('migrations persist synthetic accounts, constrain data and remain idempotent after reopening', () => {
  const file = path.join(directory, 'migration-test.sqlite');
  const initial = createStore({ filename: file, clock: () => now });
  assert.equal(initial.db.get('PRAGMA user_version').user_version, 10);
  assert.equal(initial.db.get('PRAGMA foreign_keys').foreign_keys, 1);
  initial.accounts.create(newUser('isolated-patient', 'patient'));
  initial.accounts.create(newUser('isolated-doctor', 'doctor', 'ent'));
  initial.appointments.addSlots(null, 'isolated-doctor', [starts]);
  const slot = initial.appointments.available('isolated-doctor', starts, starts + halfHour)[0];
  const saved = initial.appointments.reserve({ id: 'isolated-patient', role: 'patient' }, slot.id, () => {});
  assert.throws(() => initial.db.run("INSERT INTO patients(user_id,mrn) VALUES('missing','MRN-missing')"), /FOREIGN KEY/);
  initial.close();

  const reopened = createStore({ filename: file, clock: () => now });
  try {
    assert.equal(reopened.db.get('PRAGMA user_version').user_version, 10);
    assert.equal(reopened.appointments.find(saved.id).doctorId, 'isolated-doctor');
    assert.match(reopened.accounts.patient('isolated-patient').mrn, /^MRN-[A-F0-9]{20}$/);
    assert.equal(reopened.appointments.available('isolated-doctor', starts, starts + halfHour).length, 0);
  } finally { reopened.close(); }
});

test('admin creates role-specific accounts, MRNs are unique and profile edits preserve identity', async () => {
  for (const cookie of [patient, doctor]) {
    assert.equal((await request('/admin/accounts', cookie, {})).status, 403);
  }
  const created = await request('/admin/accounts', admin, {
    username: 'synthetic-new', displayName: 'Synthetic New Patient', role: 'patient', password: syntheticPassword,
  });
  assert.equal(created.status, 201);
  assert.deepEqual(Object.keys(created.data.user).sort(), ['displayName', 'id', 'role', 'username']);
  const createdDoctor = await request('/admin/accounts', admin, {
    username: 'synthetic-new-doctor', displayName: 'Synthetic New Doctor', role: 'doctor', specialty: 'cardiology',
    password: syntheticPassword,
  });
  assert.equal(createdDoctor.status, 201);
  const directoryResult = await request('/directory?specialty=cardiology', patient);
  assert.equal(directoryResult.data.doctors[0].id, createdDoctor.data.user.id);
  const a = await request('/patients/me/record', patient);
  const b = await request('/patients/me/record', other);
  assert.notEqual(a.data.patient.mrn, b.data.patient.mrn);
  assert.match(a.data.patient.mrn, /^MRN-[A-F0-9]{20}$/);
  for (const cookie of [admin, doctor]) assert.equal((await request('/patients/me/record', cookie)).status, 403);
  assert.equal((await request('/patients/me/record')).status, 401);
  assert.equal((await request('/patients/me', patient, { name: 'Synthetic Updated Patient' })).status, 200);
  assert.deepEqual((await request('/patients/me/record', patient)).data.patient, {
    name: 'Synthetic Updated Patient', mrn: a.data.patient.mrn,
  });
  assert.equal((await request('/auth/login', null, { username: 'patient-a', password: a.data.patient.mrn })).status, 401);
});

test('availability, concurrent slot conflicts, and booking ownership are enforced', async () => {
  const range = '?from=' + date + '&to=2030-01-02';
  assert.equal((await request('/doctors/doctor-a/availability' + range)).status, 401);
  const first = await request('/doctors/doctor-a/availability' + range, patient);
  const second = await request('/doctors/doctor-b/availability' + range, patient);
  [firstSlot, alternateSlot, overrunningSlot] = first.data.slots;
  assert.equal((await request('/doctors/doctor-a/availability?from=2030-02-30&to=2030-03-03', patient)).status, 400);
  assert.equal((await request('/appointments', null, { slotId: firstSlot.id })).status, 401);
  assert.equal((await request('/appointments', doctor, { slotId: firstSlot.id })).status, 403);
  assert.equal((await request('/appointments', patient, { slotId: firstSlot.id, patientId: 'patient-b' })).status, 400);

  const results = await Promise.all([
    request('/appointments', patient, { slotId: firstSlot.id }),
    request('/appointments', patient, { slotId: firstSlot.id }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
  const winner = results.find(result => result.status === 201);
  booking = winner.data.appointment;
  assert.match(booking.id, /^CH-[A-F0-9]{18}$/);
  assert.equal(booking.patientId, 'patient-a');
  assert.doesNotMatch(JSON.stringify(winner.data), /MRN-|token|channel/);
  assert.equal((await request('/appointments', patient, { slotId: second.data.slots[0].id })).status, 409);
  assert.equal((await request('/appointments', other, { slotId: firstSlot.id })).status, 409);
  assert.ok(!(await request('/doctors/doctor-a/availability' + range, patient)).data.slots.some(slot => slot.id === firstSlot.id));
  assert.equal((await request('/appointments/' + booking.id, patient)).status, 200);
  assert.equal((await request('/appointments/' + booking.id, doctor)).status, 200);
  for (const cookie of [other, secondDoctor]) {
    assert.equal((await request('/appointments/' + booking.id, cookie)).status, 404);
    assert.equal((await request('/appointments/' + booking.id + '/cancel', cookie, {})).status, 404);
  }
  assert.equal((await request('/appointments/' + booking.id, admin)).status, 403);
});

test('rescheduling preserves Booking ID and cancels the old consultation and its grants', async () => {
  const url = '/appointments/' + booking.id;
  assert.equal((await request(url + '/consultation/join', patient, {})).status, 409);
  now = starts - 9 * 60000;
  assert.equal((await request('/auth/session', admin)).status, 200);
  const { data: old } = await request(url + '/consultation/join', patient, {});
  assert.ok(old.token);
  const available = await request('/doctors/doctor-b/availability?from=' + date + '&to=2030-01-02', patient);
  const next = available.data.slots[1];
  const result = await request(url + '/reschedule', patient, { slotId: next.id });
  assert.equal(result.status, 200);
  rescheduled = result.data.appointment;
  assert.equal(rescheduled.id, booking.id);
  assert.equal(rescheduled.doctorId, 'doctor-b');
  assert.equal((await request(url, doctor)).status, 404);
  assert.equal((await request(url, secondDoctor)).status, 200);
  assert.equal((await request(url + '/consultation/renew', patient, { grant: old.grant })).status, 409);
  assert.deepEqual((await request(url, patient)).data.history.map(entry => entry.action), ['booked', 'rescheduled']);
  const oldRoom = store.db.get('SELECT status FROM consultations WHERE channel=?', old.channel);
  assert.equal(oldRoom.status, 'cancelled');
  assert.equal(store.db.get(`SELECT count(*) AS active FROM consultation_participants p JOIN consultations c
    ON p.consultation_id=c.id WHERE c.channel=? AND p.grant_hash IS NOT NULL`, old.channel).active, 0);
});

test('cancellation releases the slot, persists history, and makes the room inaccessible', async () => {
  const { data } = await request('/appointments', other, { slotId: alternateSlot.id });
  const url = '/appointments/' + data.appointment.id;
  const cancelled = await request(url + '/cancel', doctor, {});
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.appointment.status, 'cancelled');
  assert.equal((await request(url + '/consultation/join', other, {})).status, 409);
  assert.equal((await request(url + '/reschedule', other, { slotId: overrunningSlot.id })).status, 409);
  assert.equal((await request('/appointments', other, { slotId: alternateSlot.id })).status, 201);
  absentBooking = (await request('/appointments', other, { slotId: overrunningSlot.id })).data.appointment;
});

test('assigned patient and doctor get separate RTC identities and renewals require the same grant and session', async () => {
  const url = '/appointments/' + rescheduled.id + '/consultation';
  now = rescheduled.startsAt - 10 * 60000;
  for (const cookie of [patient, secondDoctor]) assert.equal((await request('/auth/session', cookie)).status, 200);
  assert.equal((await request(url + '/join', other, {})).status, 404);
  assert.equal((await request(url + '/join', doctor, {})).status, 404);
  assert.equal((await request(url + '/join', admin, {})).status, 403);
  assert.equal((await request(url + '/join', null, {})).status, 401);
  assert.equal((await request(url + '/join', patient, { uid: 1 })).status, 400);
  const [patientJoin, doctorJoin] = await Promise.all([
    request(url + '/join', patient, {}), request(url + '/join', secondDoctor, {}),
  ]);
  const p = patientJoin.data;
  const d = doctorJoin.data;
  assert.equal((await request(url + '/join', patient, {})).status, 409);
  assert.equal(p.grantExpiresAt, p.expiresAt);
  assert.equal(p.rtcExpiresAt - p.serverTime, 120000);
  assert.equal(p.appId, appId);
  assert.equal(p.peerUid, d.uid);
  assert.equal(d.peerUid, p.uid);
  assert.equal(p.channel, d.channel);
  assert.notEqual(p.uid, d.uid);
  assert.deepEqual(grantClaims(p), { channel: p.channel, uid: p.uid, seconds: 120 });
  assert.deepEqual(grantClaims(d), { channel: d.channel, uid: d.uid, seconds: 120 });
  const persisted = store.db.get('SELECT * FROM consultations WHERE channel=?', p.channel);
  assert.equal(new Set([persisted.patient_uid, persisted.doctor_uid, persisted.agent_uid, persisted.avatar_uid]).size, 4);
  const participant = store.db.get('SELECT * FROM consultation_participants WHERE consultation_id=? AND user_id=?',
    persisted.id, 'patient-a');
  assert.notEqual(participant.grant_hash, p.grant);
  const anotherSession = await login('patient-a');
  assert.equal((await request(url + '/join', anotherSession, {})).status, 409);
  assert.equal((await request(url + '/renew', anotherSession, { grant: p.grant })).status, 403);
  assert.equal((await request(url + '/renew', patient, { grant: d.grant })).status, 403);
  assert.equal((await request(url + '/events', patient, { grant: p.grant, event: 'joined' })).data.status, 'ready');
  assert.equal((await request(url + '/events', secondDoctor, { grant: d.grant, event: 'joined' })).data.status, 'in_progress');
  now += 100000;
  const renewed = await request(url + '/renew', patient, { grant: p.grant });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.data.uid, p.uid);
  assert.equal(renewed.data.channel, p.channel);
  assert.equal((await request(url + '/events', patient, { grant: p.grant, event: 'completed' })).status, 403);
  assert.equal((await request(url + '/events', patient, { grant: p.grant, event: 'left' })).data.status, 'in_progress');
  assert.equal((await request(url + '/events', secondDoctor, { grant: d.grant, event: 'completed' })).data.status, 'completed');
  assert.equal((await request(url + '/renew', patient, { grant: p.grant })).status, 409);
  assert.equal((await request('/appointments/' + rescheduled.id, patient)).data.appointment.status, 'completed');
  const events = store.db.all('SELECT * FROM audit_events WHERE subject_id=?', persisted.id);
  assert.deepEqual(events.filter(item => item.event === 'consultation_joined').length, 2);
  const audit = JSON.stringify(events);
  assert.doesNotMatch(audit, /MRN-|fixture password|grant_hash/);
  for (const secret of [p.token, d.token, p.grant, d.grant, participant.grant_hash]) {
    assert.ok(secret && !audit.includes(secret));
  }
});

test('failed transactions hide database errors and leave no partial appointment', async () => {
  const existing = store.db.get('SELECT count(*) AS total FROM appointments').total;
  store.db.run(`CREATE TRIGGER test_only_consultation_failure BEFORE INSERT ON consultations BEGIN
    SELECT RAISE(ABORT, 'fixture private database error'); END`);
  try {
    const free = store.appointments.available('doctor-b', starts, starts + 3 * halfHour)[0];
    const result = await request('/appointments', patient, { slotId: free.id });
    assert.equal(result.status, 500);
    assert.deepEqual(result.data, { error: 'An internal error occurred.' });
    assert.equal(store.db.get('SELECT count(*) AS total FROM appointments').total, existing);
    assert.ok(!observedLogs.join(' ').includes('fixture private database error'));
  } finally { store.db.run('DROP TRIGGER test_only_consultation_failure'); }
});

test('password change and administrator deactivation revoke sessions', async () => {
  const changed = await request('/auth/password', patient, { currentPassword: syntheticPassword, newPassword });
  assert.equal(changed.status, 204);
  assert.equal((await request('/auth/session', patient)).status, 401);
  const current = await login('patient-a', newPassword);
  assert.equal((await request('/auth/session', current)).status, 200);
  admin = await login('admin');
  assert.equal((await request('/admin/accounts/patient-a/active', admin, { active: false })).status, 200);
  assert.equal((await request('/auth/session', current)).status, 401);
});

test('elapsed consultations with no shared call persist no-show on access', async () => {
  now = absentBooking.endsAt + 1;
  other = await login('patient-b');
  const result = await request('/appointments/' + absentBooking.id, other);
  assert.equal(result.data.appointment.status, 'no_show');
  assert.equal(result.data.appointment.consultation.canJoin, false);
  assert.equal(store.appointments.find(absentBooking.id).status, 'no_show');
});
