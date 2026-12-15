'use strict';

const { Router } = require('express');
const { HttpError, requireRole, rateLimit, validateBody } = require('../middleware/security');
const { halfHour } = require('../db/appointments');
const { accountId } = require('../config');

const day = 86400000;
const bookingPattern = /^CH-[A-F0-9]{18}$/;
const grantPattern = /^[a-f0-9]{64}$/;
const slotPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function matching(value, regex) {
  return typeof value === 'string' && regex.test(value);
}

function parseDay(value) {
  if (!matching(value, /^\d{4}-\d{2}-\d{2}$/)) throw new HttpError(400, 'Invalid date range.');
  const timestamp = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, 'Invalid date range.');
  }
  return timestamp;
}

function appointmentRoutes({ appointments, consultations, scribe, clock }) {
  const router = Router();
  const participants = requireRole('patient', 'doctor');
  const patient = requireRole('patient');
  const limit = rateLimit(45, 60 * 1000, req => req.session.user.id);

  router.param('bookingId', (_req, _res, next, value) => {
    next(matching(value, bookingPattern) ? undefined : new HttpError(404, 'Appointment not found.'));
  });

  router.get('/public/directory', rateLimit(90, 60000), (req, res) => {
    const { specialty } = req.query;
    if (specialty !== undefined && !matching(specialty, accountId)) throw new HttpError(400, 'Invalid specialty.');
    const now = clock();
    const doctors = appointments.doctors(specialty ?? null).map(doctor => ({
      ...doctor,
      nextAvailableAt: appointments.available(doctor.id, now, now + 31 * day, 1)[0]?.startsAt ?? null,
    }));
    res.json({ doctors, specialties: appointments.specialties() });
  });
  router.get('/public/doctors/:doctorId/availability', rateLimit(90, 60000), (req, res) => {
    const { doctorId } = req.params;
    if (!matching(doctorId, accountId) || !appointments.doctor(doctorId)) {
      throw new HttpError(404, 'Doctor not found.');
    }
    const from = parseDay(req.query.from);
    const to = parseDay(req.query.to);
    if (to <= from || to - from > 3 * day) throw new HttpError(400, 'Invalid date range.');
    const starts = appointments.available(doctorId, from, to).map(slot => slot.startsAt);
    res.json({ starts });
  });
  router.get('/doctors/me', requireRole('doctor'), (req, res) => {
    const doctor = appointments.doctor(req.session.user.id);
    if (!doctor) throw new HttpError(404, 'Doctor profile not found.');
    res.json({ doctor });
  });

  router.get('/specialties', requireRole(), (_req, res) => res.json({ specialties: appointments.specialties() }));
  router.get('/directory', requireRole(), (req, res) => {
    const { specialty } = req.query;
    if (specialty !== undefined && !matching(specialty, accountId)) throw new HttpError(400, 'Invalid specialty.');
    res.json({ doctors: appointments.doctors(specialty ?? null) });
  });
  router.get('/doctors/:doctorId/availability', requireRole(), (req, res) => {
    if (!matching(req.params.doctorId, accountId)) throw new HttpError(400, 'Invalid doctor.');
    const from = parseDay(req.query.from);
    const to = parseDay(req.query.to);
    if (to <= from || to - from > 31 * day) throw new HttpError(400, 'Date range must be between 1 and 31 days.');
    res.json({ slots: appointments.available(req.params.doctorId, from, to) });
  });
  router.get('/doctors/:doctorId/availability/:slotId', patient, limit, (req, res) => {
    const { doctorId, slotId } = req.params;
    if (!matching(doctorId, accountId) || !matching(slotId, slotPattern)) throw new HttpError(400, 'Invalid appointment slot.');
    res.json({ slot: appointments.reviewSlot(doctorId, slotId, req.session.user.id) });
  });

  router.post('/admin/doctors/:doctorId/availability', requireRole('administrator'), limit, (req, res) => {
    const { times } = validateBody(req, ['times']);
    const now = clock();
    if (!matching(req.params.doctorId, accountId) || !Array.isArray(times) || !times.length || times.length > 120 ||
        times.some(time => !Number.isSafeInteger(time) || time % halfHour || time <= now || time > now + 366 * day)) {
      throw new HttpError(400, 'Supply up to 120 future UTC half-hour slot start times as epoch milliseconds.');
    }
    res.status(201).json({ added: appointments.addSlots(req.session.user.id, req.params.doctorId, times) });
  });

  router.post('/appointments', patient, limit, (req, res) => {
    const { slotId, followUpFor } = validateBody(req, ['slotId', 'followUpFor']);
    if (!matching(slotId, slotPattern) || (followUpFor !== undefined && !matching(followUpFor, bookingPattern))) {
      throw new HttpError(400, 'Invalid slot or follow-up reference.');
    }
    if (followUpFor) consultations.summary(req.session.user, followUpFor);
    const appointment = appointments.reserve(req.session.user, slotId, consultations.prepare, followUpFor);
    res.status(201).json({ appointment });
  });

  function publicAppointment(user, item) {
    const consultation = consultations.summary(user, item.id);
    const status = ['completed', 'no_show'].includes(consultation.status) ? consultation.status : item.status;
    const documentation = status === 'completed' ? scribe.documentationStatus(user, item.id) : 'unavailable';
    return { ...item, status, consultation, documentation };
  }

  router.get('/appointments', participants, (req, res) => {
    const user = req.session.user;
    res.json({ appointments: appointments.list(user).map(item => publicAppointment(user, item)) });
  });

  router.get('/appointments/:bookingId', participants, (req, res) => {
    const { user } = req.session;
    const { bookingId } = req.params;
    res.json({ appointment: publicAppointment(user, appointments.owned(user, bookingId)),
      history: appointments.changes(user, bookingId) });
  });

  router.post('/appointments/:bookingId/cancel', participants, limit, (req, res) => {
    validateBody(req, []);
    const appointment = appointments.change(req.session.user, req.params.bookingId, { cancelConsultation: consultations.cancel });
    scribe.changed(req.params.bookingId);
    res.json({ appointment });
  });

  router.post('/appointments/:bookingId/reschedule', patient, limit, (req, res) => {
    const { slotId } = validateBody(req, ['slotId']);
    if (!matching(slotId, slotPattern)) throw new HttpError(400, 'Invalid slot.');
    const appointment = appointments.change(req.session.user, req.params.bookingId,
      { slotId, cancelConsultation: consultations.cancel, prepareConsultation: consultations.prepare });
    scribe.changed(req.params.bookingId);
    res.json({ appointment });
  });

  router.get('/appointments/:bookingId/consultation', participants, limit, (req, res) => {
    res.json({ consultation: consultations.summary(req.session.user, req.params.bookingId) });
  });
  router.post('/appointments/:bookingId/consultation/join', participants, limit, (req, res) => {
    validateBody(req, []);
    res.json(consultations.issue(req.session, req.params.bookingId));
  });
  router.post('/appointments/:bookingId/consultation/renew', participants, limit, (req, res) => {
    const { grant } = validateBody(req, ['grant']);
    if (!matching(grant, grantPattern)) throw new HttpError(400, 'Invalid grant.');
    res.json(consultations.issue(req.session, req.params.bookingId, grant));
  });
  router.post('/appointments/:bookingId/consultation/events', participants, limit, (req, res) => {
    const { grant, event } = validateBody(req, ['grant', 'event']);
    if (!matching(grant, grantPattern) || !['joined', 'left', 'completed'].includes(event)) {
      throw new HttpError(400, 'Invalid consultation event.');
    }
    const result = consultations.event(req.session, req.params.bookingId, grant, event);
    scribe.changed(req.params.bookingId);
    res.json(result);
  });
  return router;
}

module.exports = { appointmentRoutes };
