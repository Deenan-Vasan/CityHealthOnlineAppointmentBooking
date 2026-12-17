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

test('SA_ confirmation posts six positional parameters and keeps only safe rejection diagnostics', async () => {
  const { makeTemplate } = require('../backend/services/vobiz');
  const config = whatsappConfig({ ...env, VOBIZ_AUTH_ID: 'SA_Fixture123' });
  const to = '+12025550255';
  const definition = { header:'Appointment Confirmed', footer:'CityHealth', body:'{{1}} {{2}} {{3}} {{4}} {{5}} {{6}}',
    parameters:['patientName','bookingId','doctorName','appointmentDate','appointmentTime','consultationType'] };
  const appointment = { patientName:'Synthetic Patient', id:'CH-000000000000000000', doctorName:'Synthetic Doctor',
    startsAt:Date.parse('2026-12-17T09:30:00Z') };
  const payload = makeTemplate(config, {name:'cityhealth_appointment_confirmation',language:'en'}, definition, appointment, {});
  const requestId = '5319a360-0878-4537-9f7d-122227086ee2';
  const vobizRequestId = '4ba007d4-3e8d-45d5-8218-06c078bea553';
  let calls = 0;
  const client = createVobiz(config, async (url, init) => {
    calls++;
    assert.equal(url, 'https://api.vobiz.ai/api/v1/Account/SA_Fixture123/WhatsApp/Message/');
    assert.deepEqual(init.headers, { 'X-Auth-ID':config.authId, 'X-Auth-Token':config.token,
      Accept:'application/json', 'Content-Type':'application/json' });
    assert.equal(init.method,'POST');
    assert.deepEqual(JSON.parse(init.body), { channel_id:channel, to, type:'template', template:{
      name:'cityhealth_appointment_confirmation', language:{code:'en'},
      components:[{type:calls === 3 ? 'BODY' : 'body',parameters:['Synthetic Patient',appointment.id,'Synthetic Doctor','17 Dec 2026',
        '15:00 GMT+5:30','Online consultation'].map(text=>({type:'text',text}))}],
    } });
    if (calls === 1) return Response.json({error:'meta send failed: '+JSON.stringify({
      error:{code:132012,error_subcode:2388042,message:'private '+to+' '+config.token}
    })},{status:400,headers:{'x-request-id':requestId,'X-Vobiz-Request-Id':vobizRequestId}});
    return Response.json({id:'77f5f413-494a-441b-892b-89757d728d07',meta_message_id:'wamid.accepted',
      status:calls===3?'failed':'pending', ...(calls===3 && {meta_error_code:'132012',meta_error_description:'private '+to}),
      content:'private '+to},{status:201,headers:{'x-request-id':requestId,'X-Vobiz-Request-Id':vobizRequestId}});
  });
  await assert.rejects(client.send(to,payload), error => {
    assert.equal(error.status,400);
    assert.deepEqual(error.diagnostics,{httpStatus:400,code:'132012',subcode:'2388042',requestId,vobizRequestId,
      message:'Meta reported a template parameter format mismatch.'});
    assert.ok(!JSON.stringify(error).includes(to) && !JSON.stringify(error).includes(config.token));
    return true;
  });
  const accepted = await client.send(to,payload);
  assert.equal(accepted.message.id,'77f5f413-494a-441b-892b-89757d728d07');
  assert.equal(accepted.message.meta_message_id,'wamid.accepted');
  assert.equal(accepted.message.status,'pending');
  assert.deepEqual(accepted.diagnostics,{httpStatus:201,requestId,vobizRequestId});
  assert.doesNotMatch(JSON.stringify(accepted), /private|12025550255/);
  // Exercise the proposed one-variable diagnostic with mock transport only.
  const diagnostic = { ...payload, components: payload.components.map(part=>({...part,type:'BODY'})) };
  const failed = await client.send(to,diagnostic);
  assert.equal(failed.message.status,'failed');
  assert.equal(failed.diagnostics.code,'132012');
  assert.equal(failed.diagnostics.message,'Meta reported a template parameter format mismatch.');
  assert.doesNotMatch(JSON.stringify(failed), /private|12025550255/);
  assert.equal(calls,3);
  await assert.rejects(async()=>client.send(to.slice(1),payload), {status:400});
  assert.equal(calls,3);
});

test('all seven reviewed Utility templates retain their positional values and omit category on the wire', async () => {
  const { makeTemplate, templateSpec } = require('../backend/services/vobiz');
  const reviewed = require('../.env.whatsapp-template-review.json').templates;
  const definitions = Object.fromEntries(Object.entries(reviewed).map(([name, row]) => [name, row.definition]));
  const locale = Object.fromEntries(Object.keys(reviewed).map(name =>
    ['VOBIZ_TEMPLATE_' + name.slice('cityhealth_'.length).toUpperCase() + '_LANGUAGE', 'en']));
  const configEnv = { ...env, ...locale, VOBIZ_AUTH_ID: 'SA_Fixture123',
    CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS: JSON.stringify(definitions) };
  const config = whatsappConfig(configEnv);
  const withoutDashboard = whatsappConfig({ ...configEnv, CITYHEALTH_WHATSAPP_ENABLED:'false',
    CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN:undefined });
  const appointment = { patientName:'Synthetic Patient', id:'CH-000000000000000000', doctorName:'Synthetic Doctor',
    startsAt:Date.parse('2026-12-17T09:30:00Z'), mrn:'MRN-private', summary:'Private clinical details' };
  const context = { previousStartsAt:Date.parse('2026-12-16T09:00:00Z'),
    previousConsultationStartsAt:Date.parse('2026-12-14T09:00:00Z'),
    consultationStartsAt:Date.parse('2026-12-15T09:00:00Z'), consultationReference:'Synthetic consultation reference' };
  const common = [appointment.patientName, appointment.id, appointment.doctorName];
  const schedule = ['17 Dec 2026', '15:00 GMT+5:30'];
  const online = 'Online consultation';
  const expected = {
    confirmation:[...common,...schedule,online],
    reminder:[...common,...schedule,online],
    join:[...common,...schedule,config.dashboardUrl],
    rescheduled:[...common,'16 Dec 2026','14:30 GMT+5:30',...schedule,online],
    cancelled:[...common,...schedule,online],
    summary:[...common,'15 Dec 2026',context.consultationReference,config.dashboardUrl],
    followup:[...common,...schedule,online,'14 Dec 2026'],
  };
  const sent = [];
  const vobiz = createVobiz(config, async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({id:'synthetic',status:'pending'}, {status:201});
  });
  for (const [kind, template] of Object.entries(config.templates)) {
    const definition = definitions[template.name];
    const registry = [{ name:template.name, language:'en', status:'approved', category:'UTILITY',
      waba_id:config.waba, channel_id:config.channel, components:[
        {type:'BODY',text:definition.body}, {type:'HEADER',format:'TEXT',text:definition.header},
      ] }];
    assert.equal(templateSpec(config,template,registry),template.definition);
    if (['join','summary'].includes(kind)) assert.equal(templateSpec(withoutDashboard,withoutDashboard.templates[kind],registry),null);
    const payload = makeTemplate(config,template,template.definition,appointment,{},'Asia/Kolkata',context);
    assert.equal(payload.category,'utility');
    await vobiz.send('+12025550255',payload);
    assert.deepEqual(sent.at(-1), { channel_id:channel, to:'+12025550255', type:'template', template:{
      name:template.name,language:{code:'en'},components:[{type:'body',parameters:expected[kind].map(text=>({type:'text',text}))}],
    } });
  }
  assert.equal(sent.length,7);
  assert.doesNotMatch(JSON.stringify(sent),/MRN-private|Private clinical details/);
});
