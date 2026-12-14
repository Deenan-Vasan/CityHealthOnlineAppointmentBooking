'use strict';

const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { HttpError, rateLimit, errors } = require('./middleware/security');
const { createAuth } = require('./services/auth');
const { createRtcService } = require('./services/rtc');
const { createAgentService } = require('./services/agent');
const { authRoutes } = require('./routes/auth');
const { clinicRoutes } = require('./routes/clinic');
const { voiceRoutes } = require('./routes/voice');

const root = path.resolve(__dirname, '..');
const assets = [
  'index.html', 'css/styles.css', 'css/booking.css',
  'js/config.js', 'js/auth.js', 'js/agora.js', 'js/app.js', 'js/booking.js',
];

function createApp({ config, transport, logger = console, clock = Date.now }) {
  const app = express();
  const api = express.Router();
  const auth = createAuth({ ...config, clock });
  const rtc = createRtcService(config.agora, clock);
  const agent = createAgentService({ config: config.agora, rtc, transport, clock });

  app.disable('x-powered-by');
  app.set('query parser', 'simple');
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    });
    if (config.secureCookie) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });

  api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  api.use((req, _res, next) => {
    const origin = req.get('origin');
    if (origin && !config.allowedOrigins.has(origin)) return next(new HttpError(403, 'Origin is not allowed.'));
    next();
  });
  api.use(cors({
    origin: (origin, callback) => callback(null, !!origin && config.allowedOrigins.has(origin)),
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-CityHealth-Request'],
  }));
  api.use(rateLimit(180, 60 * 1000));
  api.use((req, _res, next) => {
    if (req.method === 'POST' && (req.get('X-CityHealth-Request') !== '1' || !req.is('application/json'))) {
      return next(new HttpError(415, 'A CityHealth JSON request is required.'));
    }
    next();
  });
  api.use(express.json({ limit: '8kb', inflate: false }));
  api.use(auth.read);
  api.use('/auth', authRoutes(auth, agent.stopRoom));
  api.use(clinicRoutes(), voiceRoutes({
    rtc, agent, clock, appId: config.agora.appId, voiceEnabled: config.agora.enabled,
  }));
  api.get('/health', (_req, res) => res.json({ status: 'ok' }));
  api.get('/config', (_req, res) => res.json({ voiceEnabled: config.agora.enabled }));
  app.use('/api', api);

  app.get('/', (_req, res) => res.sendFile('index.html', { root, dotfiles: 'deny' }));
  for (const file of assets) {
    app.get('/' + file, (_req, res) => res.sendFile(file, { root, dotfiles: 'deny' }));
  }
  app.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
  app.use(errors(logger));
  return app;
}

module.exports = { createApp };
