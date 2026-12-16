'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const { test, before, after } = require('node:test');
const vm = require('node:vm');
const { createApp } = require('../backend/app');
const { loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { hashPassword } = require('../backend/services/auth');

const password = 'synthetic Phase Three test password';
const starts = Date.UTC(2030, 4, 1, 12, 30);
let now = starts - 12 * 60000;
let server, store, base, patient, doctor, otherDoctor, admin, appointment;

before(async () => {
  const clock = () => now;
  const config = loadConfig({ AGORA_APP_ID: '1'.repeat(32), AGORA_APP_CERTIFICATE: '2'.repeat(32) });
  store = createStore({ clock });
  const hashed = await hashPassword(password);
  for (const [id, role, specialty] of [
    ['fixture-patient', 'patient'], ['fixture-doctor', 'doctor', 'general'],
    ['fixture-ent', 'doctor', 'ent'], ['fixture-admin', 'administrator'],
  ]) store.accounts.create({ id, username: id, role, displayName: 'Synthetic ' + id, password: hashed, specialty });

  store.appointments.addSlots(null, 'fixture-doctor', [starts, starts + 1800000]);
  store.appointments.addSlots(null, 'fixture-ent', [starts]);
  const [slot] = store.appointments.available('fixture-doctor', starts, starts + 1800000);
  server = createApp({ config, store, clock }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  [patient, doctor, otherDoctor, admin] = await Promise.all([
    login('fixture-patient'), login('fixture-doctor'), login('fixture-ent'), login('fixture-admin'),
  ]);
  const booked = await request('/api/appointments', patient, { slotId: slot.id });
  assert.equal(booked.status, 201);
  appointment = (await booked.json()).appointment;
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  store?.close();
});

function request(path, cookie, body) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-CityHealth-Request'] = '1';
  }
  return fetch(base + path, { headers, redirect: 'manual', method: body === undefined ? 'GET' : 'POST',
    body: body === undefined ? undefined : JSON.stringify(body) });
}

async function login(username) {
  const response = await request('/api/auth/login', null, { username, password });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie').split(';')[0];
}

test('the dashboard page requires a patient or doctor and uses a private response', async () => {
  const anonymous = await request('/dashboard');
  assert.equal(anonymous.status, 302);
  assert.equal(anonymous.headers.get('location'), '/?signin=1');
  assert.equal((await request('/dashboard', admin)).headers.get('location'), '/?dashboard=restricted');
  for (const cookie of [patient, doctor]) {
    const page = await request('/dashboard', cookie);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('cache-control'), 'private, no-store');
    const html = await page.text();
    assert.match(html, /dashboardUpcoming/);
    assert.doesNotMatch(html, /Synthetic fixture|MRN-[A-F0-9]{20}/);
  }
});

test('the doctor dashboard API returns the signed-in doctor and only assigned bookings', async () => {
  assert.equal((await request('/api/doctors/me', patient)).status, 403);
  assert.equal((await request('/api/doctors/me', admin)).status, 403);
  const profile = await request('/api/doctors/me', doctor);
  assert.equal(profile.status, 200);
  assert.deepEqual((await profile.json()).doctor, {
    id: 'fixture-doctor', name: 'Synthetic fixture-doctor', specialtyId: 'general', specialty: 'General Physician',
  });
  const assigned = await (await request('/api/appointments', doctor)).json();
  assert.deepEqual(assigned.appointments.map(item => item.id), [appointment.id]);
  assert.doesNotMatch(JSON.stringify(assigned), /MRN-/);
  assert.deepEqual((await (await request('/api/appointments', otherDoctor)).json()).appointments, []);
  assert.equal((await request('/api/appointments/' + appointment.id, otherDoctor)).status, 404);
  assert.equal((await request('/api/patients/me/record', doctor)).status, 403);
  assert.match((await (await request('/api/patients/me/record', patient)).json()).patient.mrn, /^MRN-/);
});

test('public discovery filters real doctors and returns only available start times', async () => {
  const general = await (await request('/api/public/directory?specialty=general')).json();
  assert.deepEqual(general.doctors, [{
    id: 'fixture-doctor', name: 'Synthetic fixture-doctor', specialtyId: 'general', specialty: 'General Physician',
    nextAvailableAt: starts + 1800000,
  }]);
  assert.equal((await (await request('/api/public/directory?specialty=cardiology')).json()).doctors.length, 0);
  assert.equal((await request('/api/public/directory?specialty=ent&specialty=general')).status, 400);
  const query = '?from=2030-05-01&to=2030-05-02';
  const slots = await (await request('/api/public/doctors/fixture-doctor/availability' + query)).json();
  assert.deepEqual(slots, { starts: [starts + 1800000] });
  assert.equal((await request('/api/public/doctors/fixture-patient/availability' + query)).status, 404);
  assert.equal((await request('/api/doctors/fixture-doctor/availability' + query)).status, 401);
  assert.equal((await request('/assets/cityhealth-consultation.jpg')).headers.get('content-type'), 'image/jpeg');
});

test('consultation availability is tied to the assigned booking and join window', async () => {
  const url = '/api/appointments/' + appointment.id + '/consultation';
  assert.equal((await request(url, otherDoctor)).status, 404);
  const beforeWindow = await (await request(url, patient)).json();
  assert.equal(beforeWindow.consultation.canJoin, false);
  assert.equal(beforeWindow.consultation.status, 'scheduled');
  now = starts - 8 * 60000;
  const available = await (await request(url, doctor)).json();
  assert.equal(available.consultation.canJoin, true);
  assert.equal(available.consultation.status, 'ready');
  assert.match(available.consultation.reference, /^CON-\d{4}-[A-F0-9]+$/);
  assert.equal(available.consultation.reference, beforeWindow.consultation.reference);
  assert.deepEqual(Object.keys(available.consultation).sort(), ['canJoin', 'endsAt', 'opensAt', 'reference', 'rtcConfigured', 'status']);
  await request('/api/appointments/' + appointment.id + '/cancel', patient, {});
  const cancelled = await (await request(url, doctor)).json();
  assert.equal(cancelled.consultation.canJoin, false);
  assert.equal(cancelled.consultation.status, 'cancelled');
});

test('logout revokes an active consultation grant and cancellation rejects renewed access', async () => {
  const start = starts + 1800000;
  const slot = store.appointments.available('fixture-doctor', start, start + 1)[0];
  const booked = await request('/api/appointments', patient, { slotId: slot.id });
  assert.equal(booked.status, 201);
  const { appointment: newBooking } = await booked.json();
  now = start - 9 * 60000;
  // A fresh login is used to exercise an active grant being released by logout.
  const fresh = await login('fixture-patient');
  const url = '/api/appointments/' + newBooking.id + '/consultation';
  const joined = await request(url + '/join', fresh, {});
  assert.equal(joined.status, 200);
  const first = await joined.json();
  assert.equal((await request('/api/auth/logout', fresh, {})).status, 204);
  assert.equal((await request(url + '/renew', fresh, { grant: first.grant })).status, 401);
  assert.equal(store.db.get(`SELECT count(*) AS total FROM consultation_participants p
    JOIN consultations c ON c.id=p.consultation_id WHERE c.appointment_id=? AND p.grant_hash IS NOT NULL`,
  newBooking.id).total, 0);
  const next = await login('fixture-patient');
  const second = await (await request(url + '/join', next, {})).json();
  assert.equal(second.uid, first.uid);
  assert.notEqual(second.grant, first.grant);
  assert.equal((await request('/api/appointments/' + newBooking.id + '/cancel', next, {})).status, 200);
  assert.equal((await request(url + '/renew', next, { grant: second.grant })).status, 409);
  patient = next;
});

test('an expired session loses dashboard and API access', async () => {
  now += 31 * 60000;
  assert.equal((await request('/dashboard', patient)).headers.get('location'), '/?signin=1');
  assert.equal((await request('/api/appointments', patient)).status, 401);
  assert.equal((await request('/api/doctors/me', doctor)).status, 401);
});

test('timezone handling preserves local days and disambiguates repeated DST times', () => {
  const window = new EventTarget();
  const stored = new Map();
  window.localStorage = { getItem: key => stored.get(key), setItem: (key, value) => stored.set(key, value) };
  const context = vm.createContext({ window, Event, URLSearchParams });
  vm.runInContext(fs.readFileSync(require.resolve('../js/time.js'), 'utf8'), context);
  const time = window.CityHealthTime;
  time.setZone('America/Los_Angeles');
  assert.equal(time.localDay(Date.UTC(2026, 2, 8, 7, 59)), '2026-03-07');
  assert.equal(time.localDay(Date.UTC(2026, 2, 8, 8, 0)), '2026-03-08');
  assert.notEqual(time.format(Date.UTC(2026, 10, 1, 8, 30), true), time.format(Date.UTC(2026, 10, 1, 9, 30), true));
  assert.equal(String(time.windowFor('2026-03-08')), 'from=2026-03-07&to=2026-03-10');
  time.setZone('Asia/Kolkata');
  assert.equal(time.localDay(Date.UTC(2026, 0, 1, 20)), '2026-01-02');
  assert.ok(time.format(Date.UTC(2026, 0, 1, 20), true).includes('GMT+5:30'));
  time.setZone('Not/A_Timezone');
  assert.equal(time.displayZone(), 'Asia/Kolkata');
  assert.equal(stored.size, 1);
});

test('patient dashboard interactions reschedule, explicitly cancel, and remove private content on expiry', async () => {
  class Control extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.dataset = {};
      this.open = false;
      this.elements = { name: { value: '' } };
    }
    set textContent(value) { this.content = value; this.children.length = 0; }
    get textContent() { return this.content || ''; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
    reset() { this.elements.name.value = ''; }
  }
  const elements = new Map();
  const node = id => {
    if (!elements.has(id)) elements.set(id, new Control(id));
    return elements.get(id);
  };
  const byLabel = (holder, key) => holder.children.find(control => control.textContent === key);
  const fixture = { id: 'CH-synthetic', startsAt: Date.now() + 3600000, endsAt: Date.now() + 7200000,
    doctorName: 'Synthetic Doctor', specialty: 'General Physician', status: 'scheduled',
    consultation: { status: 'scheduled', canJoin: false, opensAt: Date.now() + 3300000 } };
  const calls = [];
  const scheduled = new Map();
  let timerId = 0;
  let reschedule;
  const window = new EventTarget();
  window.location = { pathname: '/dashboard' };
  window.CityHealthTime = { fillSelect() {}, localDay: () => '2030-05-01', format: time => String(time), displayZone: () => 'UTC' };
  window.CityHealthConsultation = { close() {} };
  window.CityHealthAppointments = { open: args => { reschedule = args.appointment.id; } };
  window.CityHealthAuth = {
    ensureUser: async () => ({ role: 'patient', displayName: 'Synthetic Patient' }),
    request: async path => {
      calls.push(path);
      if (path === '/patients/me/record') return { patient: { name: 'Synthetic Patient', mrn: 'MRN-synthetic' } };
      if (path === '/appointments') return { appointments: [structuredClone(fixture)] };
      if (path.endsWith('/cancel')) { fixture.status = 'cancelled'; fixture.consultation.status = 'cancelled'; }
      return { appointment: structuredClone(fixture), history: [] };
    },
  };
  const document = Object.assign(new EventTarget(), {
    getElementById: node, createElement: tag => new Control(tag), hidden: false,
  });
  const context = vm.createContext({
    document, window, Event,
    setTimeout: callback => { scheduled.set(++timerId, callback); return timerId; },
    clearTimeout: id => scheduled.delete(id),
  });
  vm.runInContext(fs.readFileSync(require.resolve('../js/dashboard.js'), 'utf8'), context);
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  assert.equal(node('dashboardMrn').textContent, 'MRN-synthetic');
  const openDetails = () => byLabel(node('dashboardUpcoming').children[0].children[1], 'View details')
    .dispatchEvent(new Event('click'));
  openDetails();
  await flush();
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(scheduled.size, 0);
  const beforeVisibility = calls.filter(path => path === '/appointments').length;
  fixture.startsAt += 1800000;
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  assert.equal(calls.filter(path => path === '/appointments').length, beforeVisibility + 1);
  assert.ok(byLabel(node('appointmentFacts'), String(fixture.startsAt)));
  assert.equal(scheduled.size, 1);
  assert.equal(byLabel(node('appointmentDetailActions'), 'Join consultation'), undefined);
  byLabel(node('appointmentDetailActions'), 'Reschedule').dispatchEvent(new Event('click'));
  assert.equal(reschedule, fixture.id);
  openDetails();
  await flush();
  const cancel = byLabel(node('appointmentDetailActions'), 'Cancel appointment');
  cancel.dispatchEvent(new Event('click'));
  assert.ok(!calls.some(path => path.endsWith('/cancel')));
  cancel.dispatchEvent(new Event('click'));
  await flush();
  assert.equal(fixture.status, 'cancelled');
  const expired = new Event('cityhealth-session');
  expired.detail = null;
  window.dispatchEvent(expired);
  assert.equal(node('dashboardMrn').textContent, '');
  assert.equal(node('dashboardPast').children.length, 0);
  assert.match(node('dashboardStatus').textContent, /session ended/);
});
