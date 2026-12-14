'use strict';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const asyncRoute = handler => (req, res, next) => Promise.resolve()
  .then(() => handler(req, res)).catch(next);

function requireRole(...roles) {
  return (req, _res, next) => {
    if (!req.session) return next(new HttpError(401, 'Sign in to continue.'));
    if (roles.length && !roles.includes(req.session.user.role)) {
      return next(new HttpError(403, 'This account cannot perform that action.'));
    }
    next();
  };
}

function validateBody(req, allowed) {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key))) {
    throw new HttpError(400, 'Invalid request.');
  }
  return body;
}

function rateLimit(max, windowMs, keyFor = req => req.ip) {
  const counters = new Map();
  let resetAt = 0;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= resetAt) {
      counters.clear();
      resetAt = now + windowMs;
    }
    const key = keyFor(req);
    const count = counters.get(key) || 0;
    if (count >= max || (!count && counters.size >= 10000)) {
      res.set('Retry-After', String(Math.ceil((resetAt - now) / 1000)));
      return next(new HttpError(429, 'Too many requests. Try again later.'));
    }
    counters.set(key, count + 1);
    next();
  };
}

function errors(logger) {
  return (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) {
      if (err.status >= 500) logger.warn('CityHealth request failed', { status: err.status });
      return res.status(err.status).json({ error: err.message });
    }
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large' ||
        err.type === 'encoding.unsupported' || err.type === 'charset.unsupported' ||
        err.type === 'request.size.invalid' || err.type === 'request.aborted' || err instanceof URIError) {
      const status = [400, 413, 415].includes(err.status) ? err.status : 400;
      return res.status(status).json({ error: 'Invalid request.' });
    }
    if (err.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(err.errcode & 255)) {
      res.set('Retry-After', '1');
      return res.status(503).json({ error: 'The booking service is busy. Try again shortly.' });
    }
    logger.error('CityHealth internal request failure');
    res.status(500).json({ error: 'An internal error occurred.' });
  };
}

module.exports = { HttpError, asyncRoute, requireRole, validateBody, rateLimit, errors };
