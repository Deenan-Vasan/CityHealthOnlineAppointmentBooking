'use strict';

const { voiceFixture } = require('./phase7-fixture');

const hour = 3600000;
const minute = 60000;
const appointment = Date.UTC(2030, 3, 1, 16);
const template = { body: 'Booking {{1}} is coming up. Sign in at {{2}}.', parameters: ['bookingId','dashboardUrl'] };

async function reminderFixture(t, options = {}) {
  const f = await voiceFixture(t, { ...options, starts: options.starts || appointment, leadMs: options.leadMs || hour * 25,
    liveMock: options.liveMock ?? true, extraTemplates: {
      cityhealth_appointment_reminder: template, cityhealth_consultation_join: template, cityhealth_followup_reminder: template, ...options.extraTemplates,
    },
    env: { CITYHEALTH_REMINDERS_ENABLED: 'true', CITYHEALTH_REMINDERS_DRY_RUN: 'true',
      CITYHEALTH_REMINDER_WHATSAPP_ENABLED: 'true', ...options.env },
  });
  const reminders = f.app.locals.reminders;
  const db = f.store.db;
  const jobs = (bookingId = f.appointment.id) => db.all(`SELECT j.* FROM reminder_jobs j JOIN reminder_revisions r ON r.revision=j.revision
    WHERE r.booking_id=? ORDER BY j.id`, bookingId);
  const kind = (name, bookingId) => jobs(bookingId).filter(item => (item.confirmation_call ? 'confirmationCall' : item.kind) === name).at(-1);
  const moveTo = time => f.advance(time - f.clock());
  const patient = (path = '', body, expected, role = 'patient') =>
    f.request('/patients/me/reminders' + path, f.cookies[role], body, expected);
  const admin = (path = '', body, expected, role = 'administrator') =>
    f.request('/admin/reminders' + path, f.cookies[role], body, expected);
  const attendance = (id = f.appointment.id, role = 'patient', expected) =>
    f.request('/appointments/' + id + '/attendance', f.cookies[role], {}, expected);
  return { ...f, admin, patient, reminders, jobs, kind, moveTo, attendance };
}

module.exports = { reminderFixture, hour, minute };
