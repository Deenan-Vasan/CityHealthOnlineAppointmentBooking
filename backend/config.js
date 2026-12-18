'use strict';

const { isPublicHttpsOrigin } = require('./config/public-origin');
const path = require('node:path');
const { scribeConfig } = require('./config/scribe');
const { whatsappConfig } = require('./config/whatsapp');
const { outboundVoiceConfig } = require('./config/outbound-voice');
const { mobileConfig } = require('./config/mobile');
const { reminderConfig } = require('./config/reminders');

const roles = ['patient', 'doctor', 'administrator'];
const accountId = /^[a-zA-Z0-9_-]{1,64}$/;
const passwordHash = /^[a-f0-9]{32}:[a-f0-9]{64}$/;
const uidPattern = /^[1-9]\d{0,9}$/;

function loadAccounts(source) {
  if (!source) return new Map();
  const entries = JSON.parse(source);
  if (!Array.isArray(entries)) throw new Error('Invalid account configuration');
  const accounts = new Map();
  const ids = new Set();
  for (const entry of entries) {
    const { id, username, role, password, displayName } = entry;
    if (typeof id !== 'string' || !accountId.test(id) || ids.has(id) ||
        typeof username !== 'string' || !accountId.test(username) || accounts.has(username.toLowerCase()) ||
        !roles.includes(role) || typeof password !== 'string' || !passwordHash.test(password) ||
        typeof displayName !== 'string' || !displayName.trim() || displayName.length > 80 ||
        /[\u0000-\u001f\u007f]/.test(displayName)) {
      throw new Error('Invalid account configuration');
    }
    ids.add(id);
    accounts.set(username.toLowerCase(), { id, role, password, displayName: displayName.trim() });
  }
  return accounts;
}

function loadConfig(env) {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port');
  const production = env.NODE_ENV === 'production';
  if (production && env.CITYHEALTH_DEV_PSTN_FROM) throw new Error('Controlled PSTN demo is unavailable in production');
  const rtcLogSetting = env.CITYHEALTH_RTC_LOG_LEVEL;
  if (rtcLogSetting && !/^[0-4]$/.test(rtcLogSetting)) throw new Error('Invalid RTC log level');
  const rtcLogLevel = production ? Math.max(3, Number(rtcLogSetting || 3)) : Number(rtcLogSetting || 1);
  const secureCookie = production || env.SESSION_COOKIE_SECURE === 'true';
  if (production && !env.ALLOWED_ORIGINS) throw new Error('Set production origins');
  const origins = (env.ALLOWED_ORIGINS || 'http://localhost:' + port + ',http://127.0.0.1:' + port)
    .split(',').map(value => value.trim());
  for (const origin of origins) {
    const url = new URL(origin);
    if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) ||
        (secureCookie && url.protocol !== 'https:')) {
      throw new Error('Invalid allowed origin');
    }
  }

  const base = env.AGORA_API_BASE || 'https://api.agora.io';
  if (!['https://api.agora.io', 'https://api.sd-rtn.com'].includes(base)) throw new Error('Invalid Agora API origin');
  const avatarUid = env.ANAM_AVATAR_RTC_UID || '987654321';
  if (!uidPattern.test(avatarUid) || Number(avatarUid) > 0xffffffff) throw new Error('Invalid avatar UID');
  const startupTimeoutMs = Number(env.CITYHEALTH_AGENT_START_TIMEOUT_MS || 60000);
  if (!Number.isInteger(startupTimeoutMs) || startupTimeoutMs < 1000 || startupTimeoutMs > 180000) {
    throw new Error('Invalid agent startup timeout');
  }

  const agora = {
    appId: env.AGORA_APP_ID,
    certificate: env.AGORA_APP_CERTIFICATE,
    customerId: env.AGORA_CUSTOMER_ID,
    customerSecret: env.AGORA_CUSTOMER_SECRET,
    openAiKey: env.OPENAI_API_KEY,
    murfKey: env.MURF_API_KEY,
    murfVoice: env.MURF_VOICE_ID,
    anamKey: env.ANAM_API_KEY,
    avatarId: env.ANAM_AVATAR_ID,
    avatarUid: Number(avatarUid),
    startupTimeoutMs,
    base,
  };
  const configured = value => typeof value === 'string' && value.trim() && !/^YOUR_/i.test(value);
  agora.rtcEnabled = /^[a-f0-9]{32}$/i.test(agora.appId || '') &&
    /^[a-f0-9]{32}$/i.test(agora.certificate || '');
  agora.enabled = agora.rtcEnabled && [agora.customerId, agora.customerSecret, agora.openAiKey, agora.murfKey, agora.murfVoice,
      agora.anamKey, agora.avatarId].every(configured);

  const host = env.HOST || '127.0.0.1';
  if (!secureCookie && !['127.0.0.1', '::1', 'localhost'].includes(host)) {
    throw new Error('Use secure cookies on non-loopback hosts');
  }
  if (production && (!['127.0.0.1', '::1'].includes(host) || origins.some(origin => !isPublicHttpsOrigin(origin)))) {
    throw new Error('Production requires loopback and authorized public HTTPS origins');
  }
  const canonicalOrigin = origins.find(isPublicHttpsOrigin);
  const whatsapp = whatsappConfig({ ...env, CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN: env.CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN || canonicalOrigin });
  const mobile = mobileConfig(env, { host, origins, production, key: whatsapp.key });
  const outboundVoice = outboundVoiceConfig({ ...env, CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN:
    env.CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN || canonicalOrigin }, agora, whatsapp,
    { isolatedDemo: !production && port === 3002 && mobile.mode === 'demo' });
  const reminders = reminderConfig(env);
  const demo = mobile.mode === 'demo';
  const voiceFrom = env.CITYHEALTH_DEV_PSTN_FROM;
  if (voiceFrom) {
    const from = Date.parse(voiceFrom);
    const minutes = Number(env.CITYHEALTH_DEV_PSTN_MINUTES || 30);
    const limit = Number(env.CITYHEALTH_DEV_PSTN_LIMIT || 1);
    const kind = env.CITYHEALTH_DEV_PSTN_KIND;
    const phone = demo && mobile.recipients.size === 1 ? [...mobile.recipients][0] : null;
    if (production || port !== 3002 || !phone || outboundVoice.testNumbers.length !== 1 ||
        outboundVoice.testNumbers[0] !== phone || !outboundVoice.enabled || outboundVoice.dryRun || !outboundVoice.liveReady ||
        !reminders.enabled || reminders.dryRun || reminders.standardWhatsApp || !whatsapp.dryRun ||
        (whatsapp.enabled && !whatsapp.hold) || env.CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_FROM ||
        !['confirmation', 'reminder'].includes(kind) || !Number.isFinite(from) || new Date(from).toISOString() !== voiceFrom ||
        !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60 || !Number.isSafeInteger(limit) || limit < 1 || limit > 3 ||
        outboundVoice.secret === outboundVoice.relaySecret || (outboundVoice.callbackFree && (kind !== 'confirmation' || limit !== 1))) {
      throw new Error('Controlled PSTN requires a provisioned isolated port 3002 demo, an exact test recipient, a call type, and a bounded UTC window');
    }
    outboundVoice.demoWindow = { from, until: from + minutes * 60_000, limit, kind, phone };
    reminders.demoVoiceOnly = true;
  }
  if (demo) outboundVoice.demoRecipients = mobile.recipients;
  const otherDelivery = !outboundVoice.demoWindow && (outboundVoice.enabled || reminders.enabled);
  if (whatsapp.hold && (mobile.mode === 'off' || !whatsapp.dryRun || otherDelivery ||
      env.CITYHEALTH_SCRIBE_ENABLED === 'true')) {
    throw new Error('WhatsApp hold requires isolated mobile testing, dry run and disabled secondary integrations');
  }
  if (demo && ((whatsapp.enabled && !whatsapp.hold) || otherDelivery || env.CITYHEALTH_SCRIBE_ENABLED === 'true')) {
    throw new Error('Demo mobile registration requires held WhatsApp delivery and disabled secondary integrations');
  }
  const automaticStart = env.CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_FROM;
  if (automaticStart) {
    const from = Date.parse(automaticStart);
    const limit = Number(env.CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_LIMIT || 3);
    const minutes = Number(env.CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_MINUTES || 30);
    if (production || port !== 3002 || !demo || !whatsapp.enabled || !whatsapp.hold || !whatsapp.dryRun ||
        mobile.recipients.size !== 1 || !Number.isInteger(limit) || limit < 1 || limit > 10 ||
        !Number.isInteger(minutes) || minutes < 1 || minutes > 60 || !Number.isFinite(from) ||
        new Date(from).toISOString() !== automaticStart) {
      throw new Error('Transactional WhatsApp acceptance requires the isolated held demo on port 3002, one recipient, and a bounded UTC window');
    }
    whatsapp.demoTransactionWindow = { from, until: from + minutes * 60_000, limit };
  }
  whatsapp.demoTransactionStop = env.CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_STOP === 'true';
  const liveNotifications = (whatsapp.enabled && !whatsapp.dryRun) || (outboundVoice.enabled && !outboundVoice.dryRun);
  if (production && liveNotifications) {
    throw new Error('Production live delivery requires a mobile ownership verification and privacy workflow');
  }
  if (production && [env.CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN, env.CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN]
    .some(value => value && (!isPublicHttpsOrigin(value) || !origins.includes(value)))) {
    throw new Error('Notification origins must be authorized public HTTPS origins');
  }
  return { port, host, secureCookie, production, rtcLogLevel, canonicalOrigin, allowedOrigins: new Set(origins), accounts: loadAccounts(env.CITYHEALTH_ACCOUNTS_JSON),
    databasePath: path.resolve(env.CITYHEALTH_DATABASE_PATH || path.join(__dirname, '..', 'data', 'cityhealth.sqlite')), agora,
    scribe: scribeConfig(env, agora), whatsapp, mobile, outboundVoice, reminders };
}

module.exports = { loadConfig, loadAccounts, accountId };
