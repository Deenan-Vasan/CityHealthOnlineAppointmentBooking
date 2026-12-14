'use strict';

const { Router } = require('express');
const { DOCTOR_DB } = require('../config/roster');
const { HttpError, requireRole } = require('../middleware/security');

function clinicRoutes() {
  const router = Router();

  router.get('/doctors', (req, res) => {
    const { specialty } = req.query;
    if (specialty === undefined) return res.json({ doctors: DOCTOR_DB });
    if (typeof specialty !== 'string' || !Object.hasOwn(DOCTOR_DB, specialty)) {
      throw new HttpError(400, 'Unknown specialty.');
    }
    res.json({ specialty, doctors: DOCTOR_DB[specialty] });
  });

  router.get('/patients/me', requireRole('patient'), (req, res) => {
    res.json({ patient: { name: req.session.user.displayName } });
  });

  return router;
}

module.exports = { clinicRoutes };
