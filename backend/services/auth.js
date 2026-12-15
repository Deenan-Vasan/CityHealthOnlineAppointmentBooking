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

function createAuth({ accounts, secureCookie, resolveLogin = username => accounts.byUsername(username), clock = Date.now, onRevoke = () => {} }) {
  const sessions = new Map();
  const cookieName = secureCookie ? '__Host-cityhealth' : 'cityhealth';
  const cookieOptions = { httpOnly: true, secure: secureCookie, sameSite: 'strict', path: '/' };
  let pendingLogins = 0;

  function remove(session) {
    if (!session || session.revoked) return;
    session.revoked = true;
    sessions.delete(session.id);
    onRevoke(session);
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
      const account = session && accounts.byId(session.user.id);
      if (session && (expired(session, now) || !account?.active || account.version !== session.user.version)) remove(session);
      else if (session) {
        session.user.displayName = account.displayName;
        session.idleUntil = now + idleMs;
        req.session = session;
      }
    }
    next();
  }

  async function withHashLimit(operation) {
    if (pendingLogins >= 4) throw new HttpError(429, 'Too many requests. Try again later.');
    pendingLogins++;
    try { return await operation(); } finally { pendingLogins--; }
  }

  async function matches(account, password) {
    const expected = account?.password || '0'.repeat(32) + ':' + '0'.repeat(64);
    const actual = await hashPassword(password, expected.slice(0, 32));
    return timingSafeEqual(Buffer.from(actual), Buffer.from(expected)) && account?.active;
  }

  const publicUser = user => ({ id: user.id, role: user.role, displayName: user.displayName });

  async function login(req, res, username, password) {
    const account = resolveLogin(username);
    const verified = await withHashLimit(() => matches(account, password));
    const current = account && accounts.byId(account.id);
    if (!verified || !current?.active || account.version !== current.version) {
      throw new HttpError(401, 'Invalid username or password.');
    }
    const now = clock();
    for (const session of sessions.values()) if (expired(session, now)) remove(session);
    if (sessions.size >= 5000 && !req.session) throw new HttpError(503, 'Sign-in temporarily unavailable.');
    const user = { ...publicUser(current), version: current.version };
    const id = randomBytes(32).toString('hex');
    remove(req.session);
    sessions.set(id, { id, user, expiresAt: now + sessionMs, idleUntil: now + idleMs, rooms: new Map() });
    res.cookie(cookieName, id, { ...cookieOptions, maxAge: sessionMs });
    return publicUser(user);
  }

  function logout(req, res) {
    remove(req.session);
    res.clearCookie(cookieName, cookieOptions);
  }

  function revokeUser(id) {
    for (const session of sessions.values()) if (session.user.id === id) remove(session);
  }

  async function reauthenticate(session, password) {
    const account = accounts.byId(session.user.id);
    if (!await withHashLimit(() => matches(account, password))) throw new HttpError(400, 'Invalid current password.');
    const current = accounts.byId(session.user.id);
    if (session.revoked || !current?.active || current.version !== session.user.version) {
      throw new HttpError(401, 'Sign in to continue.');
    }
  }

  function changePassword(session, currentPassword, newPassword) {
    return withHashLimit(async () => {
      const account = accounts.byId(session.user.id);
      if (!await matches(account, currentPassword)) throw new HttpError(401, 'Invalid current password.');
      const password = await hashPassword(newPassword);
      if (session.revoked) throw new HttpError(401, 'Sign in to continue.');
      accounts.changePassword(session.user, password);
      revokeUser(session.user.id);
    });
  }

  return { read, login, logout, publicUser, revokeUser, changePassword, reauthenticate,
    provisionPassword: password => withHashLimit(() => hashPassword(password)) };
}

module.exports = { createAuth, hashPassword };
