'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { whatsappConfig, validVobizAuthId, validVobizAuthToken } = require('../backend/config/whatsapp');
const { createVobiz, VobizError, templateAuditReport } = require('../backend/services/vobiz');

const channel = '5f5ea72b-b7ed-4bcf-a04e-e4015235f833';
const env = {
  CITYHEALTH_WHATSAPP_ENABLED: 'true',
  CITYHEALTH_WHATSAPP_DRY_RUN: 'false',
  CITYHEALTH_WHATSAPP_DATA_KEY: 'f'.repeat(64),
  CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN: 'https://appointments.cityhealth-fixtures.com',
  VOBIZ_AUTH_TOKEN: 'mock-token',
  VOBIZ_WHATSAPP_CHANNEL_ID: channel,
  VOBIZ_WHATSAPP_WABA_ID: '1234',
  VOBIZ_WHATSAPP_PHONE_NUMBER_ID: '5678',
  VOBIZ_WHATSAPP_BUSINESS_PHONE: '+12025550111',
  VOBIZ_WHATSAPP_WEBHOOK_SECRET: 'mock-secret-with-24-characters',
};

for (const authId of ['MA_Fixture123', 'SA_Fixture123']) {
  test('WhatsApp uses the matching credential pair for ' + authId.slice(0, 3), async () => {
    const config = whatsappConfig({ ...env, VOBIZ_AUTH_ID: authId });
    assert.equal(config.webhookReady, true);
    let calls = 0;
    const client = createVobiz(config, async (url, init) => {
      calls++;
      assert.equal(url, 'https://api.vobiz.ai/api/v1/Account/' + authId + '/WhatsApp/Channel/' + channel + '/Template/');
      assert.equal(init.method, 'GET');
      assert.equal(init.headers['X-Auth-ID'], authId);
      assert.equal(init.headers['X-Auth-Token'], env.VOBIZ_AUTH_TOKEN);
      return Response.json({ items: [] });
    });
    assert.deepEqual(await client.list(), []);
    assert.equal(calls, 1);
  });
}

test('WhatsApp rejects malformed credentials before contacting Vobiz', async () => {
  for (const id of ['BA_other', 'SA_', 'ma_lower', 'SA_paths/slash', 'SA_ok\n', ' SA_ok', 'YOUR_VOBIZ_AUTH_ID']) {
    assert.equal(validVobizAuthId(id), false);
    assert.throws(() => whatsappConfig({ ...env, VOBIZ_AUTH_ID: id }), /Incomplete WhatsApp configuration/);
  }
  for (const token of ['', 'YOUR_VOBIZ_AUTH_TOKEN', 'header space', 'header\r\n', ' café']) {
    assert.equal(validVobizAuthToken(token), false);
    assert.throws(() => whatsappConfig({ ...env, VOBIZ_AUTH_ID: 'SA_Fixture', VOBIZ_AUTH_TOKEN: token }),
      /Incomplete WhatsApp configuration/);
  }
  const client = createVobiz({ authId: 'SA_invalid/form', token: 'token', channel }, async () => {
    assert.fail('Invalid credentials reached transport');
  });
  await assert.rejects(client.list(), VobizError);
});

test('an unauthorized subaccount channel returns a sanitized HTTP error without a fallback', async () => {
  const config = whatsappConfig({ ...env, VOBIZ_AUTH_ID: 'SA_Fixture' });
  for (const status of [401, 403, 404]) {
    let calls = 0;
    const client = createVobiz(config, async (_url, init) => {
      calls++;
      assert.equal(init.headers['X-Auth-ID'], config.authId);
      return Response.json({ message: 'Private tenant details' }, { status });
    });
    await assert.rejects(client.list(), error => error instanceof VobizError && error.status === status &&
      error.message === 'Vobiz request failed.');
    assert.equal(calls, 1);
  }
});

test('template audit reports the actual approved language while preserving language and manifest eligibility checks', () => {
  const config = whatsappConfig({ ...env, VOBIZ_AUTH_ID: 'SA_Fixture' });
  const entry = { name: 'cityhealth_appointment_confirmation', status: 'approved', language: 'en', category: 'UTILITY',
    account_id: config.authId, channel_id: channel, waba_id: config.waba,
    components: [{ type: 'BODY', text: 'Appointment {{1}} with {{2}}.' }] };
  const [report] = templateAuditReport(config, [entry, { ...entry, account_id: 'MA_Other', language: 'en_US' }]);
  assert.equal(report.configuredLanguage, 'en_US');
  assert.deepEqual(report.providerVariants, [{ language: 'en', status: 'approved', bodyParameterCount: 2 }]);
  assert.equal(report.compatibility, 'missing_definition');
  assert.equal(report.eligible, false);

  config.templates.confirmation.definition = { body: entry.components[0].text, parameters: ['bookingId', 'doctorName'] };
  assert.equal(templateAuditReport(config, [entry])[0].compatibility, 'no_unique_language_match');
  config.templates.confirmation.language = 'en';
  assert.equal(templateAuditReport(config, [entry])[0].compatibility, 'matches_reviewed_definition');
  assert.equal(templateAuditReport(config, [entry])[0].eligible, true);
});
