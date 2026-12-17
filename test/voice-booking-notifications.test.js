'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { reminderFixture, hour } = require('../scripts/phase8-fixture');
const { registry, phone } = require('../scripts/phase6-fixture');
const { contactCrypto } = require('../backend/services/contact-crypto');
const { createBookingNotifications } = require('../backend/services/booking-notifications');
const { createVoiceBooking } = require('../backend/services/voice-booking');

async function fixture(t, options = {}) {
  const f = await reminderFixture(t, { leadMs: 48 * hour, ...options, env: {
    CITYHEALTH_SCRIBE_ENABLED: 'false', CITYHEALTH_REMINDERS_DRY_RUN: 'false', ...options.env,
  } });
  const patient = { id: f.actors.patient, role: 'patient' };
  const db = f.store.db;
  const notifications = createBookingNotifications({ mobile: f.app.locals.mobile, whatsapp: f.wa,
    reminders: f.reminders, whatsappConfig: f.config.whatsapp, voiceConfig: f.config.outboundVoice });
  const speeches = [];
  const service = createVoiceBooking({ appointments: f.store.appointments, prepareConsultation: () => {},
    agent: { async speak(_room, text) {
      assert.equal(f.store.appointments.list(patient).length, 2);
      speeches.push(text);
    } }, notifications, clock: f.clock });

  function linkVerifiedMobile({ synthetic = false } = {}) {
    const sealed = contactCrypto(f.config.whatsapp.key).seal('mobile:' + patient.id, phone);
    db.run(`UPDATE whatsapp_contacts SET mobile_sealed=?,mobile_hash=phone_hash,mobile_verified_at=verified_at,
      mobile_synthetic=? WHERE patient_id=?`, sealed, Number(synthetic), patient.id);
  }

  async function confirm({ startsAt = f.appointment.startsAt + hour } = {}) {
    f.store.appointments.addSlots(null, f.actors.doctor, [startsAt]);
    const [slot] = f.store.appointments.available(f.actors.doctor, startsAt, startsAt + 1);
    const proposal = { id: randomUUID(), doctorId: f.actors.doctor, slotId: slot.id, startsAt, ready: true,
      expiresAt: f.clock() + 120000, timeZone: 'Asia/Kolkata', availabilityVersion: 1 };
    const room = { proposal, timeZone: proposal.timeZone, schedule: { version: 1 } };
    const result = await service.confirm(room, patient, proposal.id, 'voice');
    assert.equal(result.announced, false);
    assert.equal(result.announcementPending, true);
    assert.equal(speeches.length, 0);
    assert.equal(f.eventFor(result.appointment.id, 'confirmation').state, 'queued');
    const duplicate = await service.confirm(room, patient, proposal.id, 'voice');
    assert.equal(duplicate.announced, false);
    assert.equal(duplicate.announcementPending, true);
    assert.equal(duplicate.appointment.id, result.appointment.id);
    assert.equal(await room.bookingAnnouncement, true);
    assert.equal(speeches.length, 1);
    assert.equal(db.get("SELECT count(*) AS n FROM whatsapp_events WHERE appointment_id=? AND kind='confirmation'",
      result.appointment.id).n, 1);
    return result;
  }
  return { ...f, notifications, confirm, patient, speeches, linkVerifiedMobile };
}

test('both channels use the outbox and current revision, and attendance suppresses the call', async t => {
  const f = await fixture(t, { extraTemplates: {
    cityhealth_appointment_confirmation: {
      body: 'Hello {{1}}. Booking {{2}} with {{3}} on {{4}} at {{5}}. {{6}}.',
      parameters: ['patientName','bookingId','doctorName','appointmentDate','appointmentTime','consultationType'],
    },
  } });
  await f.verify();
  f.linkVerifiedMobile();
  await f.accept();
  await f.wa.getTemplates();
  const { appointment, notifications } = await f.confirm();
  assert.equal(notifications.confirmation, 'queued');
  assert.equal(notifications.reminder.state, 'scheduled');
  assert.equal(notifications.voice.state, 'scheduled');
  assert.match(f.speeches[0], /WhatsApp confirmation is queued.*automated reminder call is planned for thirty minutes before/);
  assert.doesNotMatch(f.speeches[0], /1202555|MRN|Synthetic patient/);
  assert.equal(f.jobs(appointment.id).length, 4);
  assert.equal(notifications.confirmationCall.state, 'scheduled');
  const detail = f.notifications.readiness(f.patient.id);
  assert.equal(detail.mobileVerified, true);
  assert.equal(detail.whatsappVerified, true);
  assert.equal(detail.voice.configured, true);
  assert.equal(detail.scheduler.enabled, true);
  await f.request('/patients/me/notification-readiness', f.cookies.doctor, undefined, 403);
  await f.request('/patients/me/notification-readiness', null, undefined, 401);
  await f.wa.tick();
  assert.equal(f.notifications.status(appointment).confirmation, 'accepted');
  const message = f.sends.find(item => item.template.components[0].parameters[1].text === appointment.id);
  assert.deepEqual(message.template.components[0].parameters.map(p => p.text).slice(0, 3),
    [appointment.patientName, appointment.id, appointment.doctorName]);
  await f.attendance(appointment.id);
  assert.equal(f.notifications.status(appointment).voice.state, 'suppressed');
  f.moveTo(f.kind('voice', appointment.id).due_at);
  f.reminders.tick();
  await f.voice.tick();
  assert.equal(f.kind('voice', appointment.id).reason, 'attendance_confirmed');
  assert.equal(f.calls.length, 0);
});

test('WhatsApp-only delivery failure keeps the voice booking committed', async t => {
  const f = await fixture(t, { send: () => Response.json({}, { status: 400 }) });
  await f.verify();
  await f.wa.getTemplates();
  const { appointment, notifications } = await f.confirm();
  assert.equal(notifications.confirmation, 'queued');
  assert.equal(notifications.voice.state, 'not_enabled');
  assert.doesNotMatch(f.speeches[0], /automated reminder call/i);
  await f.wa.tick();
  assert.equal(f.notifications.status(appointment).confirmation, 'failed');
  assert.equal(f.store.appointments.find(appointment.id).status, 'scheduled');
});

test('voice-only settings keep WhatsApp off and follow the active reminder revision', async t => {
  const f = await fixture(t);
  await f.verify();
  f.linkVerifiedMobile();
  await f.profile({ optedIn: false });
  await f.accept();
  const { appointment, notifications } = await f.confirm();
  assert.equal(notifications.confirmation, 'not_enabled');
  assert.equal(notifications.voice.state, 'scheduled');
  assert.doesNotMatch(f.speeches[0], /WhatsApp/);
  const oldJobs = f.jobs(appointment.id).map(job => job.id);
  const next = appointment.startsAt + hour;
  f.store.appointments.addSlots(null, f.actors.doctor, [next]);
  const [slot] = f.store.appointments.available(f.actors.doctor, next, next + 1);
  await f.request('/appointments/' + appointment.id + '/reschedule', f.cookies.patient, { slotId: slot.id });
  await f.request('/appointments/' + appointment.id + '/cancel', f.cookies.patient, {});
  for (const id of oldJobs) assert.equal(f.store.db.get('SELECT status FROM reminder_jobs WHERE id=?', id).status, 'obsolete');
});

test('unverified WhatsApp, disabled providers and rejected templates never generate a delivery claim', async t => {
  const f = await fixture(t, { approval: 'rejected' });
  await f.optIn();
  const { appointment, notifications } = await f.confirm();
  assert.equal(notifications.confirmation, 'verification_required');
  assert.match(f.speeches[0], /complete notification setup/);
  assert.doesNotMatch(f.speeches[0], /is queued|was sent/);
  await f.verify();
  await f.wa.getTemplates();
  // The fixture clock remains fixed, so this consent predates the dispatch.
  assert.equal(f.notifications.status(appointment).confirmation, 'template_unavailable');
  f.config.whatsapp.enabled = false;
  assert.equal(f.notifications.status(appointment).confirmation, 'disabled');
  assert.equal(f.sends.length, 0);
  assert.equal(f.notifications.readiness(f.patient.id).registeredMobile, false);
});

test('dry run reports simulations and short-notice cutoffs without contacting providers', async t => {
  const f = await fixture(t, { liveMock: false, env: {
    CITYHEALTH_REMINDERS_DRY_RUN: 'true', CITYHEALTH_OUTBOUND_VOICE_DRY_RUN: 'true',
  } });
  await f.ready();
  f.advance(5 * 60000);
  const { appointment, notifications } = await f.confirm({ startsAt: f.clock() + 25 * 60000 });
  assert.equal(notifications.confirmation, 'dry_run');
  assert.equal(notifications.reminder.state, 'expired');
  assert.equal(notifications.voice.state, 'expired');
  assert.equal(notifications.join.state, 'dry_run');
  assert.match(f.speeches[0], /dry run are simulations/);
  assert.doesNotMatch(f.speeches[0], /was sent|call is planned/);
  await f.wa.tick();
  assert.equal(f.eventFor(appointment.id, 'confirmation').state, 'dry_run');
  f.moveTo(f.kind('join', appointment.id).due_at);
  f.reminders.tick();
  assert.equal(f.kind('join', appointment.id).status, 'dry_run');
  assert.equal(f.sends.length + f.calls.length, 0);
});

test('synthetic registered destinations cannot send a live message or place a live call', async t => {
  const f = await fixture(t);
  await f.ready();
  f.linkVerifiedMobile({ synthetic: true });
  const { appointment, notifications } = await f.confirm();
  assert.equal(notifications.confirmation, 'verification_required');
  assert.notEqual(notifications.voice.state, 'scheduled');
  await f.wa.tick();
  f.moveTo(f.kind('voice', appointment.id).due_at);
  f.reminders.tick();
  await f.voice.tick();
  assert.equal(f.eventFor(appointment.id, 'confirmation').state, 'skipped');
  assert.equal(f.sends.length + f.calls.length, 0);
});
