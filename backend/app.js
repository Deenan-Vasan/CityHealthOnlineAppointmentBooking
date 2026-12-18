'use strict';

const path = require('node:path');
const express = require('express');
const cors = require('cors');
const { HttpError, rateLimit, errors } = require('./middleware/security');
const { createAuth } = require('./services/auth');
const { createRtcService } = require('./services/rtc');
const { createAgentService } = require('./services/agent');
const { createMobile } = require('./services/mobile');
const { mobileRoutes } = require('./routes/mobile');
const { authRoutes } = require('./routes/auth');
const { clinicRoutes } = require('./routes/clinic');
const { createStore } = require('./db/store');
const { createConsultations } = require('./services/consultations');
const { accountRoutes } = require('./routes/accounts');
const { appointmentRoutes } = require('./routes/appointments');
const { voiceRoutes } = require('./routes/voice');
const { createScribe } = require('./services/scribe');
const { createStt } = require('./services/stt');
const { createNoteProvider } = require('./services/clinical-note');
const { clinicalRoutes } = require('./routes/clinical');
const { createWhatsApp } = require('./services/whatsapp');
const { whatsappRoutes } = require('./routes/whatsapp');
const { createOutboundVoice } = require('./services/outbound-voice');
const { outboundVoiceRoutes } = require('./routes/outbound-voice');
const { reminderRepository } = require('./db/reminders');
const { createBookingNotifications } = require('./services/booking-notifications');
const { createReminders } = require('./services/reminders');
const { reminderRoutes } = require('./routes/reminders');

const root = path.resolve(__dirname, '..');
const assets = [
  'index.html', 'css/styles.css', 'css/booking.css', 'css/portal.css', 'css/consultation.css', 'css/clinical.css', 'assets/cityhealth-consultation.jpg',
  'js/config.js', 'js/auth.js', 'js/mobile.js', 'js/agora.js', 'js/app.js', 'js/booking.js', 'js/appointments.js', 'js/consultation-rtc.js', 'js/consultation.js', 'js/time.js', 'js/portal.js', 'js/dashboard.js', 'js/scribe-live.js', 'js/clinical.js', 'js/whatsapp.js', 'js/outbound-voice.js', 'js/reminder-schedule.js',
];

function createApp({ config, mobileAdapter, transport, sttAdapter, clinicalTransport, whatsappTransport, outboundTransport, logger = console, clock = Date.now,
  store = createStore({ clock, developmentAccounts: config.accounts }),
}) {
  const app = express();
  const api = express.Router();
  const { accounts, appointments, db } = store;
  const rtc = createRtcService(config.agora, clock);
  const consultations = createConsultations({
    db, accounts, appointments, rtc, clock, appId: config.agora.appId, avatarUid: config.agora.avatarUid,
    rtcConfigured: config.agora.rtcEnabled,
  });
  const stt = sttAdapter || (config.scribe.canReachStt ? createStt({ agora: config.agora, config: config.scribe, rtc, clock }) : null);
  const draft = config.scribe.enabled ? createNoteProvider(config.scribe, clinicalTransport) : null;
  const scribe = createScribe({ db, appointments, consultations, config: config.scribe, stt, draft, clock, logger });
  app.locals.scribe = scribe;
  const scheduling = reminderRepository(db, clock, config.reminders);
  const permitsLive = config.mobile?.permitsLive;
  const whatsapp = createWhatsApp({ db, appointments, config: config.whatsapp, transport: whatsappTransport, clock, logger,
    scheduling, permitsLive, permitsDemoWhatsApp: config.mobile?.permitsDemoWhatsApp });
  app.locals.whatsapp = whatsapp;
  const mobile = createMobile({ db, accounts, contacts: whatsapp.repo,
    config: config.mobile || { mode: 'off', key: config.whatsapp.key }, whatsappPolicy: config.whatsapp.policy,
    clock, adapter: mobileAdapter });
  app.locals.mobile = mobile;
  const outbound = createOutboundVoice({ db, appointments, contacts: whatsapp.repo, registeredDestination: mobile.destination, rtc, agora: config.agora,
    config: config.outboundVoice, transport: outboundTransport, clock, logger, scheduling, permitsLive });
  mobile.setOutbound(outbound);
  app.locals.outboundVoice = outbound;
  const reminders = createReminders({ db, repo: scheduling, clock, config: config.reminders, whatsapp, voice: outbound,
    whatsappConfig: config.whatsapp, voiceConfig: config.outboundVoice });
  app.locals.reminders = reminders;
  const notifications = createBookingNotifications({ mobile, whatsapp, reminders,
    whatsappConfig: config.whatsapp, voiceConfig: config.outboundVoice });
  const agent = createAgentService({ config: config.agora, rtc, transport, clock, appointments, db, logger });
  app.locals.voiceAgent = agent;
  const auth = createAuth({ ...config, accounts, clock, resolveLogin: mobile.resolveLogin, onRevoke: session => {
    consultations.revokeSession(session);
    for (const room of session.rooms.values()) agent.stopRoom(room).catch(() => {});
    if (stt) Promise.resolve().then(() => scribe.tick()).catch(() => logger.warn('CityHealth scribe reconciliation will be retried.'));
  } });

  app.disable('x-powered-by');
  if (config.production) app.set('trust proxy', 'loopback');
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

  app.get('/api/ready', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!app.locals.draining) {
      try {
        db.get('SELECT 1 AS ready');
        return res.json({ status: 'ready' });
      } catch { /* Return a generic readiness result. */ }
    }
    res.status(503).json({ status: 'unavailable' });
  });

  app.post('/webhooks/whatsapp', rateLimit(300, 60000),
    express.raw({ type: 'application/json', limit: '64kb', inflate: false }), (req, res) => {
      res.set('Cache-Control', 'no-store');
      whatsapp.webhook(req.body, req.get('X-Webhook-Signature'), req.get('X-Webhook-Event'));
      res.status(200).end();
    });

  const outboundHooks = express.Router();
  outboundHooks.use(rateLimit(180, 60000), express.json({ limit: '12kb', inflate: false }));
  outboundHooks.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  outboundHooks.post('/gateway', (req, res) => {
    outbound.gatewayEvent(req.get('authorization'), req.body, req.get('x-cityhealth-demo-relay') === '1');
    res.status(200).end();
  });
  for (const action of ['details', 'outcome']) {
    outboundHooks.post('/' + action, (req, res) => res.json(outbound.callTool(req.get('authorization'), req.body, action === 'outcome')));
  }
  app.use('/webhooks/outbound-voice', outboundHooks);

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
  const standardJson = express.json({ limit: '8kb', inflate: false });
  const revisionJson = express.json({ limit: '40kb', inflate: false });
  api.use((req, res, next) => {
    const parser = /^\/appointments\/CH-[A-F0-9]{18}\/documentation\/revisions\/?$/i.test(req.path) ? revisionJson : standardJson;
    parser(req, res, next);
  });
  api.use(auth.read);
  api.use(whatsappRoutes(whatsapp, config.whatsapp, mobile.demo), outboundVoiceRoutes(outbound), reminderRoutes(reminders));
  api.use('/auth', authRoutes(auth, agent.stopRoom));
  api.use(mobileRoutes(mobile, auth, notifications));
  api.use(accountRoutes({ accounts, auth }), appointmentRoutes({ appointments, consultations, scribe, clock }), clinicalRoutes(scribe));
  api.use(clinicRoutes({ accounts, appointments, clock }), voiceRoutes({
    rtc, agent, appointments, notifications, prepareConsultation: consultations.prepare, clock,
    appId: config.agora.appId, voiceEnabled: config.agora.enabled,
  }));
  api.get('/health', (_req, res) => res.json({ status: 'ok' }));
  api.get('/config', (_req, res) => res.json({
    voiceEnabled: config.agora.enabled,
    rtcLogLevel: config.rtcLogLevel,
    ...(config.agora.enabled && { agentStartupTimeoutMs: config.agora.startupTimeoutMs }),
  }));
  app.use('/api', api);

  app.get('/', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile('index.html', { root, dotfiles: 'deny' });
  });
  app.get('/dashboard', auth.read, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!req.session) return res.redirect('/?signin=1');
    if (!['patient', 'doctor'].includes(req.session.user.role)) return res.redirect('/?dashboard=restricted');
    res.sendFile('index.html', { root, dotfiles: 'deny' });
  });
  app.get(['/admin/voice-reminders','/admin/reminders'], auth.read, (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!req.session) return res.redirect('/?signin=1');
    if (req.session.user.role !== 'administrator') return res.redirect('/?dashboard=restricted');
    res.sendFile('index.html', { root, dotfiles: 'deny' });
  });
  for (const file of assets) {
    app.get('/' + file, (_req, res) => {
      if (file === 'index.html') res.set('Cache-Control', 'no-store');
      res.sendFile(file, { root, dotfiles: 'deny', maxAge: config.production && file !== 'index.html' ? '5m' : 0 });
    });
  }
  app.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
  app.use(errors(logger));
  return app;
}

module.exports = { createApp };
