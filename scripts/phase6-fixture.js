'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { makeFixture } = require('./phase5-fixture');

const phone = '+12025550123';
const business = '+12025550124';
const channel = 'c4f2b391-9577-4678-997a-d58e2775a2d0';
const waba = '123456789012';
const phoneId = '123456789013';
const secret = 'synthetic test webhook signing string';
const auth = 'MA_SYNTHETIC';
const origin = 'https://appointments.cityhealth-fixtures.com';
const definition = { body: 'Booking {{1}} with {{2}} on {{3}} at {{4}}. Visit {{5}}.',
  parameters: ['bookingId', 'doctorName', 'appointmentDate', 'appointmentTime', 'dashboardUrl'],
  buttons: ['confirm', 'reschedule', 'cancel'] };
const summaryDefinition = { body: 'A consultation summary is available. Sign in at {{1}}.', parameters: ['dashboardUrl'] };
const templates = { cityhealth_appointment_confirmation: definition, cityhealth_appointment_rescheduled: definition,
  cityhealth_appointment_cancelled: definition, cityhealth_consultation_summary: summaryDefinition };

function registry(approved = 'approved', definitions = templates) {
  return Object.entries(definitions).map(([name, item]) => ({
    name, language: 'en_US', status: approved, category: 'UTILITY', channel_id: channel, waba_id: waba,
    components: [
      ...(item.header ? [{ type: 'HEADER', format: 'TEXT', text: item.header }] : []),
      { type: 'BODY', text: item.body },
      ...(item.buttons?.length ? [{ type: 'BUTTONS',
        buttons: ['Confirm Attendance', 'Reschedule', 'Cancel Appointment'].map(text => ({ type: 'QUICK_REPLY', text })) }] : []),
    ],
  }));
}

async function fixture(t, options = {}) {
  const definitions = { ...templates, ...options.extraTemplates };
  let rows = registry(options.approval, definitions);
  const sends = [];
  const calls = [];
  const test = await makeFixture({ admin: options.admin, filename: options.filename, starts: options.starts, leadMs: options.leadMs,
    outboundTransport: options.outboundTransport, logger: options.logger, env: {
    CITYHEALTH_WHATSAPP_ENABLED: options.disabled ? 'false' : 'true',
    CITYHEALTH_WHATSAPP_DRY_RUN: options.liveMock ? 'false' : 'true',
    CITYHEALTH_WHATSAPP_DATA_KEY: 'd'.repeat(64), CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN: origin,
    VOBIZ_AUTH_ID: auth, VOBIZ_AUTH_TOKEN: 'synthetic-account-api-token', VOBIZ_WHATSAPP_CHANNEL_ID: channel,
    VOBIZ_WHATSAPP_WABA_ID: waba, VOBIZ_WHATSAPP_PHONE_NUMBER_ID: phoneId, VOBIZ_WHATSAPP_BUSINESS_PHONE: business,
    VOBIZ_WHATSAPP_WEBHOOK_SECRET: secret, CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS: JSON.stringify(definitions), ...options.env,
  }, whatsappTransport: async (url, init) => {
    calls.push([url, init]);
    assert.ok(url.startsWith('https://api.vobiz.ai/api/v1/Account/' + auth + '/WhatsApp/'));
    if (url.endsWith('/Template/Sync/')) return Response.json({ synced: rows.length });
    if (url.endsWith('/Template/')) return options.registryFailure ?
      Response.json({}, { status: 503 }) : Response.json({ items: rows });
    assert.ok(url.endsWith('/Message/'));
    const body = JSON.parse(init.body);
    sends.push(body);
    if (options.send) return options.send(body, sends.length);
    return Response.json({ id: 'vobiz-' + sends.length, meta_message_id: 'wamid.' + sends.length, status: 'pending',
      channel_id: channel, account_id: auth }, { status: 201 });
  } });
  if (t) t.after(() => test.close());
  const repo = test.app.locals.whatsapp.repo;
  const route = '/patients/me/whatsapp';
  const profile = (data, expected, actor = 'patient') => test.request(route, test.cookies[actor], data, expected);
  const optIn = (number = phone, expected) => profile({ number, optedIn: true, policy: test.config.whatsapp.policy }, expected);
  const challenge = () => test.request(route + '/verification', test.cookies.patient, {});
  const verify = async () => {
    await optIn();
    const { code } = await challenge();
    await webhook({ message: { from: phone.slice(1), id: 'wamid.verify', type: 'text', text: { body: code } } });
    assert.equal((await profile()).state, 'verified');
  };
  async function webhook({ message, status, eventId, fromWaba = waba, receiver = phoneId, badSignature = false, wrongHeader = false }) {
    const type = message ? 'message.inbound' : 'message.status';
    const time = String(Math.floor(test.clock() / 1000) - 1);
    const body = JSON.stringify({ event_id: eventId || randomUUID(), event_type: type, account_id: auth,
      occurred_at: new Date(test.clock()).toISOString(), payload: {
        object: 'whatsapp_business_account', entry: [{ id: fromWaba, changes: [{ field: 'messages',
          value: { messaging_product: 'whatsapp', metadata: { phone_number_id: receiver },
            ...(message ? { messages: [{ timestamp: time, ...message }] } :
              { statuses: [{ id: 'wamid.1', recipient_id: phone.slice(1), timestamp: time, ...status }] }) },
        }] }],
      } });
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(test.origin + '/webhooks/whatsapp', { method: 'POST', body: badSignature ? body + ' ' : body,
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Signature': signature, 'X-Webhook-Event': wrongHeader ? 'message.invalid' : type } });
    return response.status;
  }

  async function newBooking(rescheduleFrom = null, offset = 1800000) {
    const startsAt = test.appointment.startsAt + offset;
    test.store.appointments.addSlots(null, test.actors.doctor, [startsAt]);
    const [slot] = test.store.appointments.available(test.actors.doctor, startsAt, startsAt + 1);
    return (await test.request('/appointments' + (rescheduleFrom ? '/' + rescheduleFrom + '/reschedule' : ''),
      test.cookies.patient, { slotId: slot.id }, rescheduleFrom ? 200 : 201)).appointment;
  }

  return { ...test, profile, optIn, challenge, verify, webhook, newBooking, wa: test.app.locals.whatsapp, repo, sends, calls,
    setRegistry: value => { rows = value; }, eventFor: (id, kind) => test.store.db.get(
      'SELECT * FROM whatsapp_events WHERE appointment_id=? AND kind=?', id, kind) };
}

module.exports = { fixture, phone, business, channel, waba, registry };
