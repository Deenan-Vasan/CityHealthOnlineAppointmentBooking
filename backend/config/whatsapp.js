'use strict';

const { isPublicHttpsOrigin } = require('./public-origin');

const suffixes = {
  confirmation: 'appointment_confirmation', reminder: 'appointment_reminder', join: 'consultation_join',
  rescheduled: 'appointment_rescheduled', cancelled: 'appointment_cancelled', summary: 'consultation_summary',
  followup: 'followup_reminder',
};
const events = Object.keys(suffixes);
const phonePattern = /^\+[1-9]\d{6,14}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const validVobizAuthId = value => typeof value === 'string' && /^(?:MA|SA)_[A-Za-z0-9]+$/.test(value) &&
  value === value.trim();
const validVobizAuthToken = value => typeof value === 'string' && /^[!-~]+$/.test(value) &&
  !/\s/.test(value) && !/^YOUR_/i.test(value);
const actions = { confirm: 'Confirm Attendance', reschedule: 'Reschedule', cancel: 'Cancel Appointment' };
const bodyFields = new Set(['patientName', 'bookingId', 'doctorName', 'appointmentDate', 'appointmentTime', 'consultationType', 'dashboardUrl']);

const eventFields = {
  rescheduled: new Set(['previousAppointmentDate', 'previousAppointmentTime']),
  followup: new Set(['previousConsultationDate']),
  summary: new Set(['patientName', 'bookingId', 'doctorName', 'consultationDate', 'consultationReference', 'dashboardUrl']),
};

function whatsappConfig(env) {
  const enabled = env.CITYHEALTH_WHATSAPP_ENABLED === 'true';
  const hold = env.CITYHEALTH_DEV_WHATSAPP_HOLD === 'true';
  const dryRun = env.CITYHEALTH_WHATSAPP_DRY_RUN !== 'false';
  const key = /^[a-f0-9]{64}$/i.test(env.CITYHEALTH_WHATSAPP_DATA_KEY || '') ?
    Buffer.from(env.CITYHEALTH_WHATSAPP_DATA_KEY, 'hex') : null;
  const authId = env.VOBIZ_AUTH_ID;
  const token = env.VOBIZ_AUTH_TOKEN;
  const channel = env.VOBIZ_WHATSAPP_CHANNEL_ID;
  const waba = env.VOBIZ_WHATSAPP_WABA_ID;
  const webhookSecret = env.VOBIZ_WHATSAPP_WEBHOOK_SECRET;
  const businessPhone = env.VOBIZ_WHATSAPP_BUSINESS_PHONE;
  const phoneId = env.VOBIZ_WHATSAPP_PHONE_NUMBER_ID;
  const timeZone = env.CITYHEALTH_WHATSAPP_TIME_ZONE || 'Asia/Kolkata';
  const origin = env.CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN || 'https://cityhealth.example';
  const linkOriginReady = isPublicHttpsOrigin(origin);
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== 'https:') throw new Error('Invalid WhatsApp public origin');
  new Intl.DateTimeFormat('en-US', { timeZone });
  const retention = Number(env.CITYHEALTH_WHATSAPP_RETENTION_DAYS || 90);
  if (!Number.isInteger(retention) || retention < 7 || retention > 365) throw new Error('Invalid WhatsApp retention');
  const templates = Object.fromEntries(events.map(kind => {
    const suffix = suffixes[kind].toUpperCase();
    const name = 'cityhealth_' + suffixes[kind];
    if (env['VOBIZ_TEMPLATE_' + suffix] && env['VOBIZ_TEMPLATE_' + suffix] !== name) throw new Error('Unsupported WhatsApp template');
    const language = env['VOBIZ_TEMPLATE_' + suffix + '_LANGUAGE'] || 'en_US';
    if (!/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(language)) throw new Error('Invalid WhatsApp template language');
    return [kind, { name, language }];
  }));
  const manifest = env.CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS ? JSON.parse(env.CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS) : {};
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new Error('Invalid WhatsApp template definitions');
  for (const [name, definition] of Object.entries(manifest)) {
    const kind = events.find(kind => templates[kind].name === name);
    const template = templates[kind];
    if (!template || !definition || typeof definition.body !== 'string' || !definition.body.length ||
        (definition.header !== undefined && (typeof definition.header !== 'string' || /[{}]/.test(definition.header))) ||
        (definition.footer !== undefined && (typeof definition.footer !== 'string' || /[{}]/.test(definition.footer))) ||
        !Array.isArray(definition.parameters) || definition.parameters.length > 8 ||
        definition.parameters.some(field => template === templates.summary ? !eventFields.summary.has(field) :
          !bodyFields.has(field) && !eventFields[kind]?.has(field)) ||
        !Array.isArray(definition.buttons || []) || (definition.buttons || []).length > 3 ||
        (definition.buttons || []).some(action => action !== 'dashboard' && !Object.hasOwn(actions, action)) ||
        new Set(definition.buttons || []).size !== (definition.buttons || []).length) {
      throw new Error('Invalid WhatsApp template definition');
    }
    const dashboardUrl = origin + '/dashboard';
    const literal = [definition.body, definition.header || '', definition.footer || ''].join(' ');
    const urls = literal.match(/https?:\/\/[^\s<>]+/gi) || [];
    if (urls.some(link => link.replace(/[.,!)]$/, '') !== dashboardUrl)) throw new Error('Unexpected link in WhatsApp template');
    const buttons = definition.buttons || [];
    const hasDashboard = definition.parameters.includes('dashboardUrl') || buttons.includes('dashboard') ||
      definition.body.includes(origin + '/dashboard');
    if ((buttons.some(action => action !== 'dashboard') || template === templates.summary || template === templates.join) && !hasDashboard) {
      throw new Error('An authenticated dashboard link is required');
    }
    if (template === templates.summary && buttons.some(action => action !== 'dashboard')) throw new Error('Invalid summary template details');
    template.definition = definition;
  }
  const webhookReady = Boolean(validVobizAuthId(authId) && /^\d{1,30}$/.test(waba || '') &&
    /^\d{1,30}$/.test(phoneId || '') && webhookSecret && webhookSecret.length >= 24 && !/^YOUR_/.test(webhookSecret));
  if (enabled && (!key || ((!dryRun || hold) && (!webhookReady || !validVobizAuthToken(token) ||
      !uuidPattern.test(channel || '') || !phonePattern.test(businessPhone || '') ||
      (!hold && !linkOriginReady))))) throw new Error('Incomplete WhatsApp configuration');
  return { enabled, dryRun, hold, key, authId, token, channel, waba, webhookSecret, webhookReady, businessPhone, phoneId, timeZone, retention,
    dashboardUrl: origin + '/dashboard', linkOriginReady, templates, policy: 'whatsapp-appointment-v1' };
}

module.exports = { whatsappConfig, events, phonePattern, uuidPattern, actions, validVobizAuthId, validVobizAuthToken };
