'use strict';

const { Router } = require('express');
const { DOCTOR_DB } = require('../config/roster');
const { HttpError, requireRole } = require('../middleware/security');

function clinicRoutes({ accounts, appointments, clock }) {
  const router = Router();

  router.get('/doctors', (req, res) => {
    const { specialty } = req.query;
    const names = appointments.specialties().map(row => row.name);
    if (specialty !== undefined && (typeof specialty !== 'string' || !names.includes(specialty))) {
      throw new HttpError(400, 'Unknown specialty.');
    }
    const doctors = appointments.doctors(null);
    if (!doctors.length) return res.json(specialty === undefined ? { doctors: DOCTOR_DB } : {
      specialty, doctors: DOCTOR_DB[specialty] || [],
    });
    const groups = Object.fromEntries(names.map(name => [name, []]));
    const now = clock();
    for (const doctor of doctors) {
      const times = appointments.available(doctor.id, now, now + 31 * 86400000).slice(0, 12);
      const availability = { morning: [], evening: [] };
      for (const item of times) {
        const when = new Date(item.startsAt);
        const key = when.getUTCHours() < 12 ? 'morning' : 'evening';
        const time = when.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
        if (!availability[key].includes(time)) availability[key].push(time);
      }
      groups[doctor.specialty].push({ id: doctor.id, name: doctor.name, av: 'DR', fee: '', rating: '', exp: '', slots: availability });
    }
    res.json(specialty === undefined ? { doctors: groups } : { specialty, doctors: groups[specialty] });
  });

  router.get('/patients/me', requireRole('patient'), (req, res) => {
    res.json({ patient: { name: accounts.patient(req.session.user.id).name } });
  });

  return router;
}

module.exports = { clinicRoutes };
