'use strict';

const { Router } = require('express');
const { accountId } = require('../config');
const { HttpError, asyncRoute, requireRole, validateBody, rateLimit } = require('../middleware/security');

const roles = ['patient', 'doctor', 'administrator'];
function validName(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 80 && !/[\u0000-\u001f\u007f]/.test(value);
}
function validPassword(value) {
  return typeof value === 'string' && value.length >= 16 && value.length <= 256;
}
function validAccount(value) {
  return typeof value === 'string' && accountId.test(value);
}

function accountRoutes({ accounts, auth }) {
  const router = Router();
  const admin = requireRole('administrator');
  const patient = requireRole('patient');
  const limit = rateLimit(6, 15 * 60 * 1000, req => req.session.user.id);

  router.post('/admin/accounts', admin, limit, asyncRoute(async (req, res) => {
    const { username, password, role, displayName, specialty } =
      validateBody(req, ['username', 'password', 'role', 'displayName', 'specialty']);
    if (!validAccount(username) || !validPassword(password) || !roles.includes(role) || !validName(displayName) ||
        (role === 'doctor' ? !validAccount(specialty) : specialty !== undefined)) {
      throw new HttpError(400, 'Invalid account details. Doctors require a specialty.');
    }
    const hashed = await auth.provisionPassword(password);
    const actor = accounts.byId(req.session.user.id);
    if (!actor?.active || actor.version !== req.session.user.version || req.session.revoked) {
      throw new HttpError(401, 'Sign in to continue.');
    }
    res.status(201).json({ user: accounts.create(
      { username, role, displayName: displayName.trim(), password: hashed, specialty }, actor.id) });
  }));

  router.post('/admin/accounts/:id/active', admin, limit, (req, res) => {
    const { active } = validateBody(req, ['active']);
    if (!validAccount(req.params.id) || typeof active !== 'boolean') throw new HttpError(400, 'Invalid account status.');
    accounts.setActive(req.session.user.id, req.params.id, active);
    auth.revokeUser(req.params.id);
    res.json({ active });
  });

  router.get('/patients/me/record', patient, (req, res) => {
    res.json({ patient: accounts.patient(req.session.user.id) });
  });
  router.post('/patients/me', patient, (req, res) => {
    const { name } = validateBody(req, ['name']);
    if (!validName(name)) throw new HttpError(400, 'Enter a valid display name.');
    res.json({ patient: accounts.updatePatient(req.session.user.id, name.trim()) });
  });

  router.post('/auth/password', requireRole(), limit, asyncRoute(async (req, res) => {
    const { currentPassword, newPassword } = validateBody(req, ['currentPassword', 'newPassword']);
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 256 ||
        !validPassword(newPassword)) throw new HttpError(400, 'Enter your current password and a new password of at least 16 characters.');
    await auth.changePassword(req.session, currentPassword, newPassword);
    auth.logout(req, res);
    res.status(204).end();
  }));
  return router;
}

module.exports = { accountRoutes, validPassword, validName, validAccount };
