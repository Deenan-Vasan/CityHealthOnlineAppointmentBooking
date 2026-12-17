'use strict';

const { randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const { HttpError } = require('../middleware/security');
const { phonePattern } = require('../config/whatsapp');
const { contactCrypto } = require('./contact-crypto');
const { syntheticPhone } = require('../config/mobile');
const { mobileDelivery } = require('./mobile-delivery');

const minute = 60_000;
const lifetime = 10 * minute;
const termsVersion = 'cityhealth-demo-v1';
const invalidCode = () => new HttpError(400, 'The code is invalid or expired. Request a new code.');

function normalizeMobile(value) {
  if (typeof value !== 'string' || value.length > 40 || !/^[+\d\s().-]+$/.test(value)) return null;
  const digits = value.replace(/[\s().-]/g, '');
  const international = digits.replace(/^00/, '+');
  const normalized = /^\d{10}$/.test(international) ? '+91' + international : international;
  return phonePattern.test(normalized) ? normalized : null;
}

function createMobile({ db, accounts, contacts, config, whatsappPolicy, clock, adapter = mobileDelivery(config) }) {
  const crypto = contactCrypto(config.key);
  const contact = id => contacts.contact(id);
  let outbound;
  const demo = config.mode === 'demo';
  const available = config.mode === 'synthetic' && Boolean(adapter);
  const mobileRow = digest => db.get('SELECT * FROM whatsapp_contacts WHERE mobile_hash=?', digest);
  const mask = phone => '•••• ' + phone.slice(-4);

  function resolveLogin(identifier) {
    const legacy = accounts.byUsername(identifier);
    if (legacy) return legacy;
    const phone = normalizeMobile(identifier);
    const row = config.key && phone && mobileRow(contacts.destination(phone));
    return row && (!row.mobile_synthetic || available || demo) ? accounts.byId(row.patient_id) : null;
  }

  function destination(patient) {
    const row = contact(patient);
    if (!config.key || !row?.mobile_hash || (row.mobile_synthetic && !available && !demo)) return null;
    const phone = crypto.open('mobile:' + patient, row.mobile_sealed);
    return { phone, hash: row.mobile_hash, masked: mask(phone), verifiedAt: row.mobile_verified_at, synthetic: !!row.mobile_synthetic };
  }

  function discard(id) {
    if (adapter?.discard) void adapter.discard(id).catch(() => {});
  }

  function purge() {
    if (adapter?.discard) {
      for (const { id } of db.all('SELECT id FROM mobile_verification_challenges WHERE expires_at<=?', clock())) discard(id);
    }
    db.run('UPDATE mobile_verification_challenges SET code_hash=NULL,details_sealed=NULL WHERE expires_at<=? AND code_hash IS NOT NULL', clock());
    db.run('DELETE FROM mobile_verification_challenges WHERE created_at<=?', clock() - 60 * minute);
  }

  function requireDelivery(phone) {
    if (!available) throw new HttpError(503, 'Mobile verification is currently unavailable.');
    if (!(syntheticPhone.test(phone) || config.recipients?.has(phone)) || !adapter.accepts(phone)) {
      throw new HttpError(400, 'Use a reserved or authorized development test number.');
    }
  }

  async function start(purpose, phone, details, { session, provisionPassword } = {}) {
    requireDelivery(phone);
    const digest = contacts.destination(phone);
    const registered = mobileRow(digest);
    const recovery = purpose === 'recover' && registered && accounts.byId(registered.patient_id);
    const accepted = purpose === 'recover' ? recovery?.active : !registered;
    const patient = session?.user || (recovery?.active ? recovery : null);
    const sessionHash = session && crypto.digest('mobile-session', session.id);
    const id = randomBytes(24).toString('hex');
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const now = clock();
    db.transaction(() => {
      purge();
      const restricted = db.get(`SELECT count(*) AS count,max(created_at) AS latest FROM mobile_verification_challenges
        WHERE destination_hash=? AND created_at>?`, digest, now - 60 * minute);
      const accountCount = purpose === 'contact' && db.get(`SELECT count(*) AS count FROM mobile_verification_challenges
        WHERE patient_id=? AND purpose='contact' AND created_at>?`, patient.id, now - 60 * minute).count;
      if (restricted.count >= 5 || accountCount >= 5 || (restricted.latest !== null && restricted.latest > now - minute)) {
        throw new HttpError(429, 'Wait before requesting another code.');
      }
      db.run(`INSERT INTO mobile_verification_challenges
        (id,purpose,destination_hash,patient_id,auth_version,session_hash,created_at,expires_at)
        VALUES(?,?,?,?,?,?,?,?)`, id, purpose, digest, patient?.id ?? null, patient?.version ?? null, sessionHash ?? null, now, now + lifetime);
    });

    // Perform the same password work for duplicate and new registrations.
    const password = purpose === 'register' ? await provisionPassword(details.password) : undefined;
    if (accepted) {
      const sealed = crypto.seal('mobile-challenge:' + id, JSON.stringify({ ...details, password, phone }));
      db.run(`UPDATE mobile_verification_challenges SET code_hash=?,details_sealed=? WHERE id=?`,
        crypto.digest('mobile-code:' + id, code), sealed, id);
      setImmediate(async () => {
        try { await adapter.send({ id, phone, code, expiresAt: now + lifetime, purpose }); }
        catch {
          // An undelivered challenge expires. The public response remains uniform.
        }
      });
    }
    return { challengeId: id, expiresAt: now + lifetime };
  }

  function verify(purpose, id, code, session) {
    if (!available) throw new HttpError(503, 'Mobile verification is currently unavailable.');
    const row = db.get('SELECT * FROM mobile_verification_challenges WHERE id=? AND purpose=?', id, purpose);
    const sessionHash = session ? crypto.digest('mobile-session', session.id) : null;
    if (!row || row.session_hash !== sessionHash || row.expires_at <= clock() || row.attempts >= 5) throw invalidCode();
    if (session && (session.revoked || row.patient_id !== session.user.id || row.auth_version !== session.user.version)) {
      throw invalidCode();
    }
    db.run('UPDATE mobile_verification_challenges SET attempts=attempts+1 WHERE id=?', id);
    const supplied = crypto.digest('mobile-code:' + id, code);
    const expected = row.code_hash || '0'.repeat(64);
    if (!timingSafeEqual(Buffer.from(supplied), Buffer.from(expected)) || !row.details_sealed) {
      if (row.attempts === 4) consume(id);
      throw invalidCode();
    }
    const details = JSON.parse(crypto.open('mobile-challenge:' + id, row.details_sealed));
    if (!(syntheticPhone.test(details.phone) || config.recipients?.has(details.phone))) throw invalidCode();
    return { row, details };
  }

  function consume(id) {
    discard(id);
    db.run('UPDATE mobile_verification_challenges SET code_hash=NULL,details_sealed=NULL WHERE id=?', id);
  }

  function ensureCurrent(row) {
    const current = db.get('SELECT code_hash,expires_at FROM mobile_verification_challenges WHERE id=?', row.id);
    if (!current?.code_hash || current.expires_at <= clock() || current.code_hash !== row.code_hash) throw invalidCode();
    if (row.patient_id) {
      const account = accounts.byId(row.patient_id);
      if (!account?.active || account.version !== row.auth_version) throw invalidCode();
    }
  }

  function setMobile(patient, phone, verifiedAt) {
    const digest = contacts.destination(phone);
    if (mobileRow(digest)) {
      if (demo) throw new HttpError(409, 'This mobile number cannot be registered.');
      throw invalidCode();
    }
    const previous = contact(patient);
    if (previous && (previous.mobile_hash || (previous.phone_hash && (demo || previous.phone_hash !== digest)))) {
      contacts.clearContact(patient);
    }
    outbound.setConsent(patient, null, null, false);
    const now = clock();
    db.run(`INSERT INTO whatsapp_contacts(patient_id,state,policy,consent_at,updated_at,mobile_sealed,mobile_hash,mobile_verified_at,mobile_synthetic)
      VALUES(?,'withdrawn',?,?,?,?,?,?,1) ON CONFLICT(patient_id) DO UPDATE SET mobile_sealed=excluded.mobile_sealed,
      mobile_hash=excluded.mobile_hash,mobile_verified_at=excluded.mobile_verified_at,mobile_synthetic=1,
      phone_sealed=CASE WHEN phone_hash=excluded.mobile_hash THEN NULL ELSE phone_sealed END,updated_at=excluded.updated_at`,
    patient, whatsappPolicy, now, now, crypto.seal('mobile:' + patient, phone), digest, verifiedAt);
  }

  function demoMobile(phone) {
    if (!demo) throw new HttpError(404, 'Demo registration is disabled.');
    if (!syntheticPhone.test(phone) && !config.recipients.has(phone)) {
      throw new HttpError(400, 'Use a reserved or authorized development test number.');
    }
  }

  async function registerDemo({ name, phone, password }, provisionPassword) {
    demoMobile(phone);
    const hashed = await provisionPassword(password);
    accounts.create({ username: 'mobile:' + randomBytes(16).toString('hex'), displayName: name,
      password: hashed, role: 'patient' }, null, user => {
      setMobile(user.id, phone, null);
      db.run('UPDATE patients SET account_terms_version=?,account_terms_at=? WHERE user_id=?',
        termsVersion, clock(), user.id);
      accounts.audit(user.id, 'patient_demo_mobile_registered', user.id);
    });
  }

  function changeDemoMobile(phone, session) {
    demoMobile(phone);
    db.transaction(() => {
      const { id, version } = session.user;
      const current = accounts.byId(id);
      if (!current?.active || current.version !== version || session.revoked) {
        throw new HttpError(409, 'Sign in again to change your mobile number.');
      }
      setMobile(id, phone, null);
      db.run('UPDATE users SET auth_version=auth_version+1 WHERE id=?', id);
      accounts.audit(id, 'patient_demo_mobile_changed', id);
    });
  }

  function invalidateDemoChallenges() {
    if (!demo) return;
    db.transaction(() => {
      db.run('UPDATE whatsapp_contacts SET challenge_hash=NULL,challenge_until=NULL WHERE challenge_hash IS NOT NULL OR challenge_until IS NOT NULL');
      db.run('UPDATE mobile_verification_challenges SET code_hash=NULL,details_sealed=NULL WHERE code_hash IS NOT NULL OR details_sealed IS NOT NULL');
    });
  }

  function finishRegistration(id, code) {
    const { row, details } = verify('register', id, code);
    accounts.create({ username: 'mobile:' + randomBytes(16).toString('hex'), displayName: details.name,
      password: details.password, role: 'patient' }, null, user => {
      ensureCurrent(row);
      setMobile(user.id, details.phone, clock());
      db.run('UPDATE patients SET gender=?,account_terms_version=?,account_terms_at=? WHERE user_id=?',
        details.gender ?? null, termsVersion, clock(), user.id);
      if (details.termsVersion !== termsVersion ||
          (details.whatsapp && details.whatsappPolicy !== whatsappPolicy) ||
          (details.voice && details.voicePolicy !== outbound.policy)) {
        throw new HttpError(409, 'The terms or preferences changed. Review them and register again.');
      }
      if (details.whatsapp) contacts.setConsent(user.id, details.phone, details.whatsappPolicy);
      if (details.voice) outbound.setConsent(user.id, destination(user.id), null, true);
      consume(id);
    });
  }

  function finishContact(id, code, session) {
    const { row, details } = verify('contact', id, code, session);
    db.transaction(() => {
      ensureCurrent(row);
      setMobile(row.patient_id, details.phone, clock());
      db.run('UPDATE users SET auth_version=auth_version+1 WHERE id=?', row.patient_id);
      accounts.audit(row.patient_id, 'patient_mobile_verified', row.patient_id);
      consume(id);
    });
  }

  async function finishRecovery(id, code, password, provisionPassword) {
    const { row } = verify('recover', id, code);
    const hashed = await provisionPassword(password);
    accounts.changePassword({ id: row.patient_id, version: row.auth_version }, hashed, () => {
      ensureCurrent(row);
      if (contact(row.patient_id)?.mobile_hash !== row.destination_hash) throw invalidCode();
      consume(id);
    });
    return row.patient_id;
  }

  function readiness(patient) {
    const row = contact(patient);
    const voice = outbound.notificationStatus(patient);
    const target = destination(patient);
    const mobileVerified = Boolean(target?.verifiedAt && (!demo || !target.synthetic));
    const registeredMobile = Boolean(row?.mobile_hash);
    const whatsappConsent = Boolean(row?.phone_hash && row.state !== 'withdrawn' && row.policy === whatsappPolicy);
    const whatsappVerified = whatsappConsent && contacts.channelVerified(row);
    if (demo) {
      const authorizedTestDestination = Boolean(target?.synthetic && config.permitsDemoWhatsApp(target.phone));
      const heldWhatsAppAuthorized = Boolean(contacts.demoDestination(row));
      return { demo, registeredMobile, mobileVerified, mockMobileVerification: false, whatsappConsent, whatsappVerified,
        authorizedTestDestination, heldWhatsAppAuthorized, voiceConsent: voice.optedIn,
        voiceVerified: mobileVerified || whatsappVerified || voice.demoAuthorized, demoVoiceAuthorized: voice.demoAuthorized,
        setupIncomplete: false };
    }
    return { registeredMobile, mobileVerified, mockMobileVerification: Boolean(target?.synthetic), whatsappConsent, whatsappVerified,
      voiceConsent: voice.optedIn, voiceVerified: Boolean(voice.verifiedNumber),
      setupIncomplete: !mobileVerified || (whatsappConsent && !whatsappVerified) ||
        (!whatsappConsent && !voice.optedIn) };
  }

  function profile(patient) {
    const whatsApp = contacts.profile(patient);
    const voice = outbound.profile(patient);
    return { ...readiness(patient), name: accounts.patient(patient).name, maskedMobile: destination(patient)?.masked ?? null,
      canVerifyMobile: available, whatsappPolicy, voicePolicy: voice.policy, voiceLanguages: voice.languages,
      voiceLanguage: voice.language, whatsappCanVerify: !demo && whatsApp.enabled && whatsApp.canVerify, whatsappHistory: whatsApp.messages,
      whatsappReplies: whatsApp.replies, voiceHistory: voice.calls };
  }

  function consent(patient, { channel, optedIn, policy, language }) {
    db.transaction(() => {
      const target = destination(patient);
      if (optedIn && !target) throw new HttpError(409, demo ? 'Register a mobile number before granting consent.' :
        'Verify your account mobile before granting consent.');
      if (channel === 'whatsapp') {
        if (optedIn) contacts.setConsent(patient, target.phone, policy);
        else contacts.clearContact(patient);
      } else {
        const voice = outbound.notificationStatus(patient);
        if (optedIn && (voice.policy !== policy || !voice.languages.includes(language))) {
          throw new HttpError(409, 'Review the current call consent and language.');
        }
        outbound.setConsent(patient, target, language, optedIn);
      }
    });
    return profile(patient);
  }

  return { start, finishRegistration, finishContact, finishRecovery, destination, profile, consent, readiness, purge, resolveLogin,
    demo, registerDemo, changeDemoMobile, invalidateDemoChallenges, available,
    policies: () => ({ termsVersion, whatsappPolicy, voicePolicy: outbound.policy }), setOutbound: service => { outbound = service; } };
}

module.exports = { createMobile, normalizeMobile, termsVersion };
