'use strict';

const { timingSafeEqual } = require('node:crypto');
const express = require('express');
const { validDemoEvent } = require('../backend/services/pstn-events');

const base = '/webhooks/outbound-voice/';
const secretPattern = /^[a-f0-9]{64}$/;

function createVoiceProxy({ mode, upstreamPort, gatewaySecret, relaySecret, transport = fetch }) {
  if (!['gateway', 'tools'].includes(mode) || upstreamPort !== 3002 ||
      (mode === 'gateway' && (!secretPattern.test(gatewaySecret || '') || !relaySecret || relaySecret.length < 32 ||
        gatewaySecret === relaySecret))) throw new Error('Invalid isolated voice proxy configuration');
  const app = express();
  app.disable('x-powered-by');
  const parse = express.json({ limit: '12kb', inflate: false });
  app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  function authorizeGateway(req, res, next) {
    const candidate = req.path.slice('/pstn/'.length);
    if (req.url !== req.path || !secretPattern.test(candidate) ||
        !timingSafeEqual(Buffer.from(candidate), Buffer.from(gatewaySecret))) return res.sendStatus(404);
    next();
  }

  const forward = (path, authorization, relay) => async (req, res, next) => {
    try {
      const response = await transport('http://127.0.0.1:' + upstreamPort + base + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3500),
        headers: { 'Content-Type': 'application/json', Authorization: authorization(req),
          ...(relay && { 'X-CityHealth-Demo-Relay': '1' }) },
        body: JSON.stringify(req.body),
      });
      if (relay || !response.ok) return res.status(response.status).end();
      return res.status(response.status).json(await response.json());
    } catch { return res.status(502).end(); }
  };
  function jsonOnly(req, res, next) {
    if (!req.is('application/json')) return res.sendStatus(415);
    next();
  }

  if (mode === 'gateway') {
    app.post('/pstn/:secret', authorizeGateway, jsonOnly, parse, (req, res, next) => {
      if (!validDemoEvent(req.body)) return res.sendStatus(400);
      next();
    }, forward('gateway', () => 'Bearer ' + relaySecret, true));
  } else {
    for (const path of ['details', 'outcome']) {
      app.post(base + path, (req, res, next) => {
        if (req.url !== base + path || !/^Bearer [a-f0-9]{64}$/.test(req.get('authorization') || '')) return res.sendStatus(403);
        next();
      }, jsonOnly, parse, forward(path, req => req.get('authorization'), false));
    }
  }
  app.use((_req, res) => res.status(404).end());
  app.use((err, _req, res, _next) => res.status([400, 413, 415].includes(err.status) ? err.status : 400).end());
  return app;
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  try {
    const config = require('../backend/config').loadConfig(process.env);
    if (config.production || config.port !== 3002 || config.mobile.mode !== 'demo') throw new Error();
    const toolOrigin = createVoiceProxy({ mode: 'tools', upstreamPort: config.port });
    const listeners = [[toolOrigin, 3004]];
    if (!config.outboundVoice.callbackFree) {
      const gateway = createVoiceProxy({ mode: 'gateway', upstreamPort: config.port,
        gatewaySecret: process.env.CITYHEALTH_DEV_PSTN_GATEWAY_PATH_SECRET, relaySecret: config.outboundVoice.relaySecret });
      listeners.unshift([gateway, 3003]);
    }
    for (const [app, port] of listeners) {
      const server = app.listen(port, '127.0.0.1', () => console.info('Isolated voice proxy listening on port ' + port));
      server.on('error', () => { console.error('Isolated voice proxy failed to bind.'); process.exit(1); });
    }
  } catch {
    console.error('Isolated voice proxy configuration is incomplete.');
    process.exitCode = 1;
  }
}

module.exports = { createVoiceProxy };
