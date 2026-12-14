'use strict';

const { Router } = require('express');
const { asyncRoute, HttpError, rateLimit, requireRole, validateBody } = require('../middleware/security');
const { fields } = require('../services/clinical-note');
const bookingPattern = /^CH-[A-F0-9]{18}$/;
const grantPattern = /^[a-f0-9]{64}$/;

function clinicalRoutes(scribe) {
  const router = Router();
  const participant = requireRole('patient', 'doctor');
  const doctor = requireRole('doctor');
  const patient = requireRole('patient');
  const userLimit = (count) => rateLimit(count, 60000, req => req.session.user.id);
  const interaction = userLimit(15);
  const generateLimit = userLimit(4);
  const relay = userLimit(65);
  const base = '/appointments/:bookingId';
  const active = base + '/scribe';
  const documents = base + '/documentation';

  router.param('bookingId', (_req, _res, next, value) => {
    next(bookingPattern.test(value) ? undefined : new HttpError(404, 'Appointment not found.'));
  });
  const user = req => req.session.user;
  const booking = req => req.params.bookingId;
  const bad = () => new HttpError(400, 'Invalid clinical request.');
  const isVersion = value => Number.isSafeInteger(value) && value >= 0;
  const isGrant = value => typeof value === 'string' && grantPattern.test(value);
  router.get(active, participant, (req, res) => res.json(scribe.status(user(req), booking(req))));
  router.post(active + '/consent', participant, interaction, (req, res) => {
    const { grant, policy, decision } = validateBody(req, ['grant', 'policy', 'decision']);
    if ((!isGrant(grant) && decision !== 'withdrawn') || typeof policy !== 'string' ||
        !['accepted', 'declined', 'withdrawn'].includes(decision)) throw bad();
    res.json(scribe.consent(req.session, booking(req), grant, policy, decision));
  });
  router.post(active + '/stop', doctor, interaction, (req, res) => {
    validateBody(req, []);
    scribe.stop(user(req), booking(req));
    res.sendStatus(204);
  });
  router.post(active + '/retry', doctor, interaction, (req, res) => {
    validateBody(req, []);
    scribe.retry(user(req), booking(req));
    res.sendStatus(204);
  });
  router.post(active + '/segments', doctor, relay, (req, res) => {
    const { grant, publisherUid, packets } = validateBody(req, ['grant', 'publisherUid', 'packets']);
    if (!isGrant(grant) || !Number.isSafeInteger(publisherUid) || !Array.isArray(packets) || !packets.length ||
        packets.length > 6 || packets.some(packet => typeof packet !== 'string' || !packet.length || packet.length > 4600)) throw bad();
    res.json(scribe.ingest(req.session, booking(req), grant, publisherUid, packets));
  });
  router.get(documents, doctor, (req, res) => {
    const revision = req.query.revision === undefined ? undefined : Number(req.query.revision);
    if (revision !== undefined && (!/^\d+$/.test(String(req.query.revision)) || !isVersion(revision))) throw bad();
    res.json(scribe.documentation(user(req), booking(req), revision));
  });
  router.post(documents + '/generate', doctor, generateLimit, asyncRoute(async (req, res) => {
    const { version } = validateBody(req, ['version']);
    if (!isVersion(version)) throw bad();
    res.json(await scribe.generate(user(req), booking(req), version));
  }));
  router.post(documents + '/revisions', doctor, interaction, (req, res) => {
    const { version, note, flags } = validateBody(req, ['version', 'note', 'flags']);
    if (!isVersion(version) || !Array.isArray(flags) || flags.length > fields.length ||
        new Set(flags).size !== flags.length || flags.some(field => !fields.includes(field))) throw bad();
    res.json(scribe.save(user(req), booking(req), version, note, flags));
  });
  router.post(documents + '/approve', doctor, interaction, (req, res) => {
    const { version, confirmed } = validateBody(req, ['version', 'confirmed']);
    if (!isVersion(version) || confirmed !== true) throw bad();
    scribe.approve(user(req), booking(req), version);
    res.sendStatus(204);
  });
  router.get(base + '/summary', patient, (req, res) => res.json(scribe.summary(user(req), booking(req))));
  return router;
}

module.exports = { clinicalRoutes };
