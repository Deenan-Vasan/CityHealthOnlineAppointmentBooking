'use strict';

const { Router } = require('express');
const { HttpError, asyncRoute, rateLimit, requireRole, validateBody } = require('../middleware/security');

function whatsappRoutes(whatsapp, config, demo) {
  const router = Router();
  const patient = requireRole('patient');
  const admin = requireRole('administrator');
  const changes = rateLimit(12, 60000, req => req.session.user.id);
  const verification = rateLimit(4, 60000, req => req.session.user.id);
  const templateLimit = rateLimit(6, 60000, req => req.session.user.id);
  const route = '/patients/me/whatsapp';
  const id = req => req.session.user.id;

  function ensureEnabled() {
    if (!config.enabled) throw new HttpError(503, 'WhatsApp notifications are disabled.');
  }

  router.get(route, patient, (req, res) => res.json(whatsapp.repo.profile(id(req))));
  router.post(route, patient, changes, (req, res) => {
    const { number, policy, optedIn } = validateBody(req, ['number', 'policy', 'optedIn']);
    if (optedIn === false && number === undefined && policy === undefined) {
      return res.json(whatsapp.repo.withdraw(id(req)));
    }
    if (demo) throw new HttpError(404, 'Set your demo notification preferences in the patient dashboard.');
    if (optedIn !== true) throw new HttpError(400, 'Explicit WhatsApp consent is required.');
    ensureEnabled();
    res.json(whatsapp.repo.optIn(id(req), number, policy));
  });
  router.post(route + '/verification', patient, verification, (req, res) => {
    validateBody(req, []);
    ensureEnabled();
    res.json(whatsapp.repo.challenge(id(req)));
  });

  const templates = async (res, sync) => {
    try { res.json({ templates: await whatsapp.getTemplates(sync) }); }
    catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, 'Vobiz template status is temporarily unavailable.');
    }
  };
  router.get('/admin/whatsapp/templates', admin, templateLimit, asyncRoute((_req, res) => templates(res, false)));
  router.post('/admin/whatsapp/templates/sync', admin, templateLimit, asyncRoute((req, res) => {
    validateBody(req, []);
    return templates(res, true);
  }));
  return router;
}

module.exports = { whatsappRoutes };
