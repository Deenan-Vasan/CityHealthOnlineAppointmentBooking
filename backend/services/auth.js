'use strict';

const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { HttpError } = require('../middleware/security');

const derive = promisify(scrypt);
const hashOptions = { N: 65536, r: 8, p: 2, maxmem: 80 * 1024 * 1024 };
const sessionMs = 8 * 60 * 60 * 1000;
const idleMs = 30 * 60 * 1000;

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  const key = await derive(password, Buffer.from(salt, 'hex'), 32, hashOptions);
  return salt + ':' + key.toString('hex');
}

function createAuth({ accounts, secureCookie, clock = Date.now }) {
  const sessions = new Map();
  const cookieName = secureCookie ? '__Host-cityhealth' : 'cityhealth';
  const cookieOptions = { httpOnly: true, secure: secureCookie, sameSite: 'strict', path: '/' };
  let pendingLogins = 0;

  function remove(session) {
    if (!session) return;
    session.revoked = true;
    sessions.delete(session.id);
  }

  function expired(session, now) {
    return session.expiresAt <= now || session.idleUntil <= now;
  }

  function read(req, _res, next) {
    const id = (req.get('cookie') || '').split(';').map(part => part.trim())
      .find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
    if (id && /^[a-f0-9]{64}$/.test(id)) {
      const session = sessions.get(id);
      const now = clock();
      if (session && expired(session, now)) remove(session);
      else if (session) {
        session.idleUntil = now + idleMs;
        req.session = session;
      }
    }
    next();
  }

  async function login(req, res, username, password) {
    if (pendingLogins >= 4) throw new HttpError(429, 'Too many requests. Try again later.');
    const account = accounts.get(username.toLowerCase());
    const expected = account?.password || '0'.repeat(32) + ':' + '0'.repeat(64);
    pendingLogins++;
    try {
      const actual = await hashPassword(password, expected.slice(0, 32));
      if (!timingSafeEqual(Buffer.from(actual), Buffer.from(expected)) || !account) {
        throw new HttpError(401, 'Invalid username or password.');
      }
    } finally {
      pendingLogins--;
    }
    const now = clock();
    for (const session of sessions.values()) if (expired(session, now)) remove(session);
    if (sessions.size >= 5000 && !req.session) throw new HttpError(503, 'Sign-in temporarily unavailable.');
    const user = { id: account.id, role: account.role, displayName: account.displayName };
    const id = randomBytes(32).toString('hex');
    remove(req.session);
    sessions.set(id, { id, user, expiresAt: now + sessionMs, idleUntil: now + idleMs, rooms: new Map() });
    res.cookie(cookieName, id, { ...cookieOptions, maxAge: sessionMs });
    return user;
  }

  function logout(req, res) {
    remove(req.session);
    res.clearCookie(cookieName, cookieOptions);
  }

  return { read, login, logout };
}

module.exports = { createAuth, hashPassword };
