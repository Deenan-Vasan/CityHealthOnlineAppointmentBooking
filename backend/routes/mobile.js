'use strict';

const { Router } = require('express');
const { HttpError, asyncRoute, rateLimit, requireRole, validateBody } = require('../middleware/security');
const { validName, validPassword } = require('./accounts');
const { normalizeMobile, termsVersion } = require('../services/mobile');

const genders = ['woman', 'man', 'nonbinary', 'self_described', 'prefer_not_to_say'];

function validMobile(value) {
  const phone = normalizeMobile(value);
  if (!phone) throw new HttpError(400, 'Enter a mobile number with its international country code.');
  return phone;
}

function demoNumber(value) {
  if (typeof value !== 'string' || !/^(\+|00)/.test(value.trim())) {
    throw new HttpError(400, 'Include the international country code.');
  }
  return validMobile(value);
}

function credentials(body) {
  if (!validPassword(body.password) || body.password !== body.confirmPassword) {
    throw new HttpError(400, 'Enter matching passwords of at least 16 characters.');
  }
}

function challenge(body) {
  if (typeof body.challengeId !== 'string' || !/^[a-f0-9]{48}$/.test(body.challengeId) ||
      typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) {
    throw new HttpError(400, 'Enter the six-digit verification code.');
  }
  return [body.challengeId, body.code];
}

function mobileRoutes(mobile, auth, notifications) {
  const router = Router();
  const patient = requireRole('patient');
  const startLimit = rateLimit(10, 15 * 60_000);
  const finishLimit = rateLimit(30, 15 * 60_000);
  const profileLimit = rateLimit(12, 60_000, req => req.session.user.id);
  const provision = auth.provisionPassword;

  router.get('/auth/mobile', (_req, res) => res.json({ verificationAvailable: mobile.available,
    ...(mobile.demo && { demo: true }), ...mobile.policies() }));
  router.post('/auth/register', startLimit, asyncRoute(async (req, res) => {
    if (!mobile.demo) throw new HttpError(404, 'Demo registration is disabled.');
    const body = validateBody(req, ['name','mobile','password','confirmPassword','terms','termsVersion']);
    credentials(body);
    if (!validName(body.name) || body.terms !== true || body.termsVersion !== termsVersion) {
      throw new HttpError(400, 'Enter your name and acknowledge the current terms and privacy notice.');
    }
    await mobile.registerDemo({ name: body.name.trim(), phone: demoNumber(body.mobile), password: body.password }, provision);
    res.status(201).json({ registered: true });
  }));
  router.use(['/auth/register/start','/auth/register/verify','/auth/recovery',
    '/patients/me/contact/start','/patients/me/contact/verify'], (_req, _res, next) => {
    if (mobile.demo) throw new HttpError(404, 'Code verification is disabled in this demo.');
    next();
  });
  router.post('/auth/register/start', startLimit, asyncRoute(async (req, res) => {
    const body = validateBody(req, ['name','mobile','gender','password','confirmPassword','terms','termsVersion','whatsapp','voice','whatsappPolicy','voicePolicy']);
    credentials(body);
    if (!validName(body.name) || (body.gender !== undefined && !genders.includes(body.gender)) ||
        body.terms !== true || body.termsVersion !== termsVersion ||
        (body.whatsapp === true && body.whatsappPolicy !== mobile.policies().whatsappPolicy) ||
        (body.voice === true && body.voicePolicy !== mobile.policies().voicePolicy) ||
        [body.whatsapp, body.voice].some(value => value !== undefined && typeof value !== 'boolean')) {
      throw new HttpError(400, 'Enter your name and acknowledge the current terms and privacy notice.');
    }
    const details = { name: body.name.trim(), gender: body.gender, password: body.password,
      termsVersion: body.termsVersion,
      whatsappPolicy: body.whatsapp === true ? body.whatsappPolicy : undefined,
      voicePolicy: body.voice === true ? body.voicePolicy : undefined,
      whatsapp: body.whatsapp === true, voice: body.voice === true };
    res.status(202).json(await mobile.start('register', validMobile(body.mobile), details, { provisionPassword: provision }));
  }));
  router.post('/auth/register/verify', finishLimit, (req, res) => {
    mobile.finishRegistration(...challenge(validateBody(req, ['challengeId','code'])));
    res.status(201).json({ registered: true });
  });

  router.post('/auth/recovery/start', startLimit, asyncRoute(async (req, res) => {
    const { mobile: number } = validateBody(req, ['mobile']);
    res.status(202).json(await mobile.start('recover', validMobile(number), {}));
  }));
  router.post('/auth/recovery/verify', finishLimit, asyncRoute(async (req, res) => {
    const body = validateBody(req, ['challengeId','code','password','confirmPassword']);
    credentials(body);
    const id = await mobile.finishRecovery(...challenge(body), body.password, provision);
    auth.revokeUser(id);
    if (req.session?.user.id === id) auth.logout(req, res);
    res.status(204).end();
  }));

  router.get('/patients/me/contact', patient, (req, res) => res.json(mobile.profile(req.session.user.id)));
  router.get('/patients/me/notification-readiness', patient, (req, res) => res.json(notifications.readiness(req.session.user.id)));
  router.post('/patients/me/contact/mobile', patient, profileLimit, asyncRoute(async (req, res) => {
    if (!mobile.demo) throw new HttpError(404, 'Demo mobile changes are disabled.');
    const { mobile: number, currentPassword } = validateBody(req, ['mobile','currentPassword']);
    const phone = demoNumber(number);
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 256) {
      throw new HttpError(400, 'Enter your current password.');
    }
    await auth.reauthenticate(req.session, currentPassword);
    mobile.changeDemoMobile(phone, req.session);
    auth.revokeUser(req.session.user.id);
    auth.logout(req, res);
    res.status(204).end();
  }));
  router.post('/patients/me/contact/start', patient, startLimit, asyncRoute(async (req, res) => {
    const { mobile: number, currentPassword } = validateBody(req, ['mobile','currentPassword']);
    const phone = validMobile(number);
    if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 256) {
      throw new HttpError(400, 'Enter your current password.');
    }
    await auth.reauthenticate(req.session, currentPassword);
    res.status(202).json(await mobile.start('contact', phone, {}, { session: req.session }));
  }));
  router.post('/patients/me/contact/verify', patient, finishLimit, (req, res) => {
    mobile.finishContact(...challenge(validateBody(req, ['challengeId','code'])), req.session);
    auth.revokeUser(req.session.user.id);
    auth.logout(req, res);
    res.status(204).end();
  });
  router.post('/patients/me/contact/consent', patient, profileLimit, (req, res) => {
    const body = validateBody(req, ['channel','optedIn','policy','language']);
    if (!['whatsapp','voice'].includes(body.channel) || typeof body.optedIn !== 'boolean') {
      throw new HttpError(400, 'Choose an explicit notification preference.');
    }
    res.json(mobile.consent(req.session.user.id, body));
  });
  return router;
}

module.exports = { mobileRoutes };
