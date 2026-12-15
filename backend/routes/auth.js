'use strict';

const { Router } = require('express');
const { normalizeMobile } = require('../services/mobile');
const { accountId } = require('../config');
const { HttpError, asyncRoute, requireRole, validateBody, rateLimit } = require('../middleware/security');

function authRoutes(auth, stopRoom) {
  const router = Router();
  const loginLimit = rateLimit(10, 15 * 60 * 1000);

  router.post('/login', loginLimit, asyncRoute(async (req, res) => {
    const { username, password } = validateBody(req, ['username', 'password']);
    if (typeof username !== 'string' || (!accountId.test(username) && !normalizeMobile(username)) ||
        typeof password !== 'string' || !password || password.length > 256) {
      throw new HttpError(400, 'Enter a valid mobile number or username and password.');
    }
    const user = await auth.login(req, res, username, password);
    if (req.session) await Promise.allSettled([...req.session.rooms.values()].map(stopRoom));
    res.json({ user });
  }));

  router.get('/session', requireRole(), (req, res) => res.json({ user: auth.publicUser(req.session.user) }));

  router.post('/logout', asyncRoute(async (req, res) => {
    const rooms = req.session ? [...req.session.rooms.values()] : [];
    auth.logout(req, res);
    await Promise.allSettled(rooms.map(stopRoom));
    res.status(204).end();
  }));

  return router;
}

module.exports = { authRoutes };
