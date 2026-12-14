'use strict';

const { Router } = require('express');
const { HttpError, requireRole, rateLimit, validateBody } = require('../middleware/security');

const booking = /^CH-[A-F0-9]{18}$/;
const id = /^[a-f0-9]{32}$/;
const confirmation = /^[a-f0-9]{64}$/;

function outboundVoiceRoutes(voice) {
  const router = Router();
  const patient = requireRole('patient');
  const admin = requireRole('administrator');
  const limit = rateLimit(12, 60000, req => req.session.user.id);

  router.get('/patients/me/voice-reminders', patient, (req, res) => res.json(voice.profile(req.session.user.id)));
  router.post('/patients/me/voice-reminders', patient, limit, (req, res) => {
    const body = validateBody(req, ['optedIn','version','language']);
    if (typeof body.optedIn !== 'boolean' || (body.optedIn && (typeof body.version !== 'string' || typeof body.language !== 'string'))) {
      throw new HttpError(400, 'Choose a voice reminder preference.');
    }
    res.json(voice.consent(req.session.user.id, body));
  });
  router.post('/patients/me/voice-reminders/:callId/verify', patient, limit, (req, res) => {
    validateBody(req, []);
    if (!id.test(req.params.callId)) throw new HttpError(404, 'Reminder call not found.');
    res.json(voice.verify(req.session.user.id, req.params.callId));
  });

  router.get('/admin/voice-reminders/preview/:bookingId', admin, limit, (req, res) => {
    if (!booking.test(req.params.bookingId)) throw new HttpError(404, 'Appointment not found.');
    res.json(voice.preview(req.session, req.params.bookingId));
  });
  router.post('/admin/voice-reminders', admin, limit, (req, res) => {
    const body = validateBody(req, ['bookingId','confirmation','confirmed']);
    if (typeof body.bookingId !== 'string' || !booking.test(body.bookingId) || typeof body.confirmation !== 'string' ||
        !confirmation.test(body.confirmation) || body.confirmed !== true) throw new HttpError(400, 'Confirm the reviewed test call.');
    res.status(202).json(voice.preview(req.session, body.bookingId, body.confirmation));
  });
  router.get('/admin/voice-reminders/:callId', admin, (req, res) => {
    const item = id.test(req.params.callId) && voice.adminStatus(req.params.callId);
    if (!item) throw new HttpError(404, 'Test call not found.');
    res.json(item);
  });
  return router;
}

module.exports = { outboundVoiceRoutes };
