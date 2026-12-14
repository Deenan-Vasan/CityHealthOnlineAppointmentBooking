'use strict';

const { Router } = require('express');
const { HttpError, requireRole, rateLimit, validateBody } = require('../middleware/security');

function reminderRoutes(reminders) {
  const router = Router();
  const patient = requireRole('patient');
  const administrator = requireRole('administrator');
  const limit = rateLimit(12, 60000, req => req.session.user.id);
  const patientPath = '/patients/me/reminders';
  const adminPath = '/admin/reminders';

  router.get(patientPath, patient, (req, res) => res.json(reminders.profile(req.session.user.id)));
  router.post(patientPath + '/time-zone', patient, limit, (req, res) => {
    const { timeZone } = validateBody(req, ['timeZone']);
    res.json(reminders.setZone(req.session.user.id, timeZone));
  });
  router.post('/appointments/:bookingId/attendance', patient, limit, (req, res) => {
    validateBody(req, []);
    if (!/^CH-[0-9A-F]{18}$/.test(req.params.bookingId)) throw new HttpError(404, 'Appointment not found.');
    res.json({ attendance: reminders.confirm(req.session.user.id, req.params.bookingId) });
  });
  router.get(adminPath, administrator, (req, res) => res.json(reminders.admin()));
  router.post(adminPath + '/pause', administrator, limit, (req, res) => {
    const { paused } = validateBody(req, ['paused']);
    if (typeof paused !== 'boolean') throw new HttpError(400, 'Choose whether to pause reminders.');
    res.json(reminders.pause(req.session.user.id, paused));
  });
  router.post(adminPath + '/preview', administrator, limit, (req, res) => {
    validateBody(req, []);
    res.json(reminders.preview());
  });
  router.post(adminPath + '/reconcile', administrator, limit, (req, res) => {
    validateBody(req, []);
    res.json({ ...reminders.tick(), ...reminders.admin() });
  });
  return router;
}

module.exports = { reminderRoutes };
