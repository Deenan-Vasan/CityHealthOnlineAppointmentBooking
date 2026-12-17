'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

class Element extends EventTarget {
  constructor() {
    super();
    this.open = false;
    this.disabled = false;
    this.hidden = false;
    this.textContent = '';
    this.value = '';
    this.options = [];
    this.validity = { valid: true };
  }
  replaceChildren(...options) { this.options = options; this.value = options[0]?.value || ''; }
  showModal() { this.open = true; }
  focus() {}
  close() { this.open = false; this.dispatchEvent(new Event('close')); }
}

async function flush() { await new Promise(resolve => setImmediate(resolve)); }

test('an AI slot proposal only preselects availability and confirmation waits on the committed booking', async () => {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
  };
  const form = document.getElementById('manualBookingForm');
  form.elements = Object.fromEntries(['specialty', 'doctor', 'date', 'slot'].map(name => [name, new Element()]));
  form.reset = () => { for (const field of Object.values(form.elements)) field.value = ''; };
  form.querySelector = () => document.getElementById('submit');
  form.reportValidity = () => Boolean(form.elements.slot.value);
  document.getElementById('bookingOverlay').classList = { contains: () => false };
  const profile = document.getElementById('appointmentProfile');
  profile.elements = { name: new Element() };
  const window = new EventTarget();
  const requested = [];
  let acknowledgeReservation;
  let availableForReview = true;
  const startsAt = Date.now() + 86400000;
  window.CityHealthAuth = {
    ensureUser: async () => ({ role: 'patient', id: 'synthetic-user' }),
    currentUser: async () => ({ role: 'patient', id: 'synthetic-user' }),
    request: async (endpoint, body) => {
      requested.push({ endpoint, body });
      if (endpoint === '/directory') return { doctors: [{ id: 'synthetic-doc', name: 'Synthetic Doctor', specialtyId: 'general' }] };
      if (endpoint === '/specialties') return { specialties: [{ id: 'general', name: 'General' }] };
      if (endpoint.endsWith('/availability/slot-fixture')) {
        if (!availableForReview) throw new Error('Unavailable');
        return { slot: { id: 'slot-fixture', startsAt } };
      }
      if (endpoint.startsWith('/doctors/')) return { slots: [{ id: 'slot-fixture', startsAt }] };
      if (endpoint === '/appointments') return new Promise(resolve => { acknowledgeReservation = resolve; });
      throw new Error('Unexpected browser request');
    },
  };
  const context = vm.createContext({
    document, window, Event, URLSearchParams, Option: function (label, value) { Object.assign(this, { label, value }); },
  });
  vm.runInContext(fs.readFileSync(require.resolve('../js/time.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(require.resolve('../js/appointments.js'), 'utf8'), context);
  window.CityHealthTime.setZone('Asia/Calcutta');
  const proposal = { doctor_id: 'synthetic-doc', slot_id: 'slot-fixture', starts_at: new Date(startsAt).toISOString() };
  availableForReview = false;
  await window.CityHealthAppointments.openProposal(proposal);
  assert.equal(document.getElementById('manualBooking').open, false);
  availableForReview = true;
  await window.CityHealthAppointments.openProposal({ ...proposal, starts_at: new Date(startsAt + 60000).toISOString() });
  assert.equal(document.getElementById('manualBooking').open, false);
  await window.CityHealthAppointments.openProposal({
    doctor_id: 'synthetic-doc', slot_id: 'slot-fixture', starts_at: new Date(startsAt).toISOString(),
  });
  assert.equal(form.elements.slot.value, 'slot-fixture');
  assert.ok(requested.every(request => request.body === undefined));
  const feedback = document.getElementById('manualBookingFeedback');
  assert.doesNotMatch(feedback.textContent, /Confirmed/);

  document.getElementById('bookingReviewButton').dispatchEvent(new Event('click'));
  await flush();
  assert.ok(requested.every(request => request.body === undefined));
  assert.equal(document.getElementById('bookingReview').hidden, false);
  assert.match(document.getElementById('bookingReviewDetails').textContent, /GMT\+5:30/);
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.equal(requested.at(-1).endpoint, '/appointments');
  assert.equal(requested.at(-1).body.slotId, 'slot-fixture');
  assert.deepEqual(Object.keys(requested.at(-1).body), ['slotId']);
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await flush();
  assert.equal(requested.filter(call => call.endpoint === '/appointments').length, 1);
  assert.doesNotMatch(feedback.textContent, /Confirmed/);
  acknowledgeReservation({ appointment: { id: 'CH-fixture', doctorName: 'Synthetic Doctor', startsAt, status: 'scheduled' } });
  await flush();
  assert.match(feedback.textContent, /Confirmed · CH-fixture/);
});

test('consultation UI publishes microphone, limits remote media to the assigned peer, renews, and leaves', async () => {
  const elements = new Map();
  const document = {
    createElement: () => new Element(),
    getElementById(id) {
      if (!elements.has(id)) {
        const element = new Element();
        element.dataset = {};
        element.setAttribute = () => {};
        elements.set(id, element);
      }
      return elements.get(id);
    },
  };
  const actions = [];
  const events = new Map();
  const microphone = { stop: () => actions.push('mic stop'), close: () => actions.push('mic close') };
  const client = {
    on: (event, handler) => events.set(event, handler),
    join: async (_appId, channel, _token, uid) => { actions.push(['join', channel, uid]); },
    publish: async () => { actions.push('publish'); },
    subscribe: async peer => { actions.push(['subscribe', peer.uid]); },
    renewToken: async token => { actions.push(['renew', token]); },
    leave: async () => { actions.push('leave'); },
  };
  const window = new EventTarget();
  window.createConsultationScribe = () => ({ sync() {}, setAccess() {} });
  const requests = [];
  let now = 10000;
  const grant = {
    appId: 'fake-app-id', channel: 'consulting-fixture', uid: 100, peerUid: 200, grant: 'fixture-grant',
  };
  window.CityHealthTime = { format: () => 'Synthetic appointment time' };
  window.CityHealthAuth = { request: async (endpoint, body, options) => {
    requests.push({ endpoint, body, options });
    if (endpoint.endsWith('/join') || endpoint.endsWith('/renew')) return {
      ...grant, token: endpoint.endsWith('/join') ? 'fixture-token' : 'renewed-fixture',
      serverTime: now, rtcExpiresAt: now + 120000, grantExpiresAt: now + 120000, endsAt: 900000,
    };
    return {};
  } };
  const agora = { createClient: () => client, createMicrophoneAudioTrack: async () => microphone };
  const context = vm.createContext({
    document, window, Event, navigator: { mediaDevices: { getUserMedia() {} } },
    performance: { now: () => now }, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    CityHealthAgora: { _loadSDK: async () => agora },
    CityHealthRtcDiagnostics: { log() {}, network: () => () => {} },
  });
  for (const file of ['consultation-rtc', 'consultation']) {
    vm.runInContext(fs.readFileSync(require.resolve('../js/' + file + '.js'), 'utf8'), context);
  }
  window.CityHealthConsultation.open({
    id: 'CH-fixture', patientName: 'Synthetic Patient', doctorName: 'Synthetic Doctor', consultation: { canJoin: true },
  }, { role: 'patient' });
  assert.equal(requests.length, 0);
  document.getElementById('consultationMicrophone').dispatchEvent(new Event('click'));
  await flush();
  assert.equal(requests.length, 0);
  document.getElementById('consultationJoin').dispatchEvent(new Event('click'));
  await flush();
  assert.deepEqual(actions, [['join', 'consulting-fixture', 100], 'publish']);
  assert.equal(requests[1].body.event, 'joined');
  await events.get('user-published')({ uid: 999 }, 'audio');
  await events.get('user-published')({ uid: 200, audioTrack: { play: () => actions.push('play') } }, 'audio');
  assert.deepEqual(actions.slice(2), [['subscribe', 200], 'play']);
  now += 90000;
  await events.get('token-privilege-will-expire')();
  assert.equal(requests[2].body.grant, 'fixture-grant');
  assert.deepEqual(actions.at(-1), ['renew', 'renewed-fixture']);
  window.CityHealthConsultation.close();
  await flush();
  assert.equal(requests[3].body.event, 'left');
  assert.equal(requests[3].options.keepalive, true);
  assert.deepEqual(actions.slice(-3), ['mic stop', 'mic close', 'leave']);
});

test('the scripted booking calendar can highlight a slot beyond tomorrow', () => {
  const slot = { dataset: { time: '3:30 PM' }, classList: { toggle() {} } };
  const selected = new Element();
  const document = { addEventListener() {}, querySelectorAll: () => [slot], getElementById: () => selected };
  const context = vm.createContext({ document, window: {} });
  vm.runInContext(fs.readFileSync(require.resolve('../js/booking.js'), 'utf8'), context);
  vm.runInContext("selectedCalDay = 2; highlightSlot('3:30 PM');", context);
  assert.match(selected.textContent, /3:30 PM selected/);
});

test('the current review confirms on fresh standalone speech even when the model only published an earlier signal', () => {
  const decisions = [];
  const document = { addEventListener() {} };
  const context = vm.createContext({ document, window: {}, decisions });
  vm.runInContext(fs.readFileSync(require.resolve('../js/booking.js'), 'utf8'), context);
  vm.runInContext(`
    confirmVoiceReview = (...args) => decisions.push(args);
    currentBookingSignal = signal => signal.availability_version === 2;
    voiceReview = { id: 'current-proposal', turnsAtReview: 5, availabilityVersion: 2 };
    const signal = { type: 'ui_signal', action: 'booking_confirm', proposal_id: 'current-proposal' };
    voiceUserTurns = 5;
    confirmFromFinalTranscript('No, do not confirm this appointment.', 5);
    handleUISignal(signal);
    confirmFromFinalTranscript('Yes, but change the time.', 6);
    confirmFromFinalTranscript('Confirm this appointment.', 5);
    voiceReview.availabilityVersion = 1;
    confirmFromFinalTranscript('Confirm this appointment.', 7);
    voiceReview.availabilityVersion = 2;
    confirmFromFinalTranscript('Confirm this appointment.', 8);
    confirmFromFinalTranscript('Confirm this appointment.', 8);
  `, context);
  assert.deepEqual(JSON.parse(JSON.stringify(decisions)), [['voice', 'confirm this appointment']]);
});

test('the booking screen recovers a committed confirmation after losing the initial response', async () => {
  const elements = new Map();
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { hidden: true });
      return elements.get(id);
    },
  };
  const window = new EventTarget();
  const actions = [];
  window.addEventListener('cityhealth-appointments-changed', () => actions.push('dashboards updated'));
  const context = vm.createContext({ document, window, Event, actions });
  vm.runInContext(fs.readFileSync(require.resolve('../js/booking.js'), 'utf8'), context);
  await vm.runInContext(`(async () => {
    flowRunning = true;
    currentStep = 4;
    currentBookingSignal = () => true;
    voiceReview = { id: 'proposal', availabilityVersion: 2, timeZone: 'Asia/Kolkata' };
    const committed = { id: 'CH-000000000000000001', status: 'scheduled' };
    const notifications = { confirmation: 'failed' };
    bookingAgent = {
      async bookingConfirm(id) { actions.push(['confirm', id]); throw new Error('Response lost'); },
      async bookingReconcile(id) {
        actions.push(['reconcile', id, currentStep]);
        return { appointment: committed, notifications, announcementPending: true };
      },
    };
    goToStep = step => { currentStep = step; actions.push(['step', step]); };
    renderVoiceDetails = (_target, appointment) => actions.push(['booking', appointment.id]);
    renderVoiceNotifications = status => actions.push(['notification', status.confirmation]);
    refreshVoiceNotifications = () => {};
    setAgentText = () => {};
    finishVoiceBooking = () => {};
    await confirmVoiceReview('voice', 'confirm this appointment');
  })()`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [
    ['confirm', 'proposal'], ['reconcile', 'proposal', 4], 'dashboards updated',
    ['step', 5], ['booking', 'CH-000000000000000001'], ['notification', 'failed'],
  ]);
  assert.equal(elements.get('s5VoiceCard').hidden, false);
});

test('the live calendar groups the backend slots and discards a superseded availability response', async () => {
  const elements = new Map();
  const document = {
    addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, Object.assign(new Element(), { parentElement: {}, children: [],
        replaceChildren() { this.children = []; }, append(child) { this.children.push(child); } }));
      return elements.get(id);
    },
    createElement: () => Object.assign(new Element(), { dataset: {} }),
  };
  const zone = 'Asia/Kolkata';
  const requests = [];
  const window = { CityHealthTime: { displayZone: () => zone, localDay: () => '2026-12-16' } };
  const agent = {
    bookingZone: zone, bookingLocalDate: '2026-12-16', isConnected: true, availabilityVersion: 1,
    bookingSlots(doctor, day) { return new Promise(resolve => requests.push({ doctor, day, resolve })); },
  };
  const context = vm.createContext({ document, window, agent, URLSearchParams });
  vm.runInContext(fs.readFileSync(require.resolve('../js/booking.js'), 'utf8'), context);
  vm.runInContext("bookingAgent = agent; confirmedDoctor.id = 'doctor';", context);
  const first = vm.runInContext('renderLiveSlots(0)', context);
  const second = vm.runInContext('renderLiveSlots(1)', context);
  assert.deepEqual(requests.map(({ day }) => day), ['2026-12-16', '2026-12-17']);
  requests[1].resolve({ availabilityVersion: 1, slots: [
    { id: 'correct-slot', localTime: '2:00 PM', utcOffset: '+05:30', period: 'afternoon' },
  ] });
  await second;
  requests[0].resolve({ availabilityVersion: 1, slots: [
    { id: 'stale-slot', localTime: '5:00 PM', utcOffset: '+05:30', period: 'evening' },
  ] });
  await first;
  const afternoon = document.getElementById('s4AfternoonSlots');
  assert.equal(afternoon.parentElement.hidden, false);
  assert.equal(afternoon.children[0].textContent, '2:00 PM · UTC+05:30');
  assert.equal(afternoon.children[0].dataset.slotId, 'correct-slot');
  assert.equal(document.getElementById('s4MorningSlots').parentElement.hidden, true);
  assert.equal(document.getElementById('s4EveningSlots').parentElement.hidden, true);
});
