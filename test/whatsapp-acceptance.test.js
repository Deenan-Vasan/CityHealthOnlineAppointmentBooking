'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { fixture } = require('../scripts/phase6-fixture');
const { createWebhookProxy } = require('../scripts/whatsapp-webhook-proxy');
const { loadConfig } = require('../backend/config');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return server.address().port;
}

test('webhook proxy forwards only a signed POST with the original body and drops ambient credentials', async t => {
  const bytes = Buffer.from('{ "payload": "é", "number": 1 }\n');
  const signature = 'a'.repeat(64);
  const observed = [];
  const upstreamPort = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    observed.push({ headers: req.headers, bytes: Buffer.concat(chunks) });
    res.end('upstream details');
  }));
  const port = await listen(t, createWebhookProxy(upstreamPort));
  const base = 'http://127.0.0.1:' + port;
  const headers = { 'Content-Type': 'application/json', 'X-Webhook-Signature': signature, 'X-Webhook-Event': 'message.status' };
  const send = (route, options = {}) => fetch(base + route, { method: 'POST', headers, body: bytes, ...options });
  for (const route of ['/', '/dashboard', '/.env', '/backend/app.js', '/data/cityhealth.sqlite',
    '/.env.whatsapp-template-review.json', '/admin/reminders', '/api/auth/register/start', '/api/auth/recovery/start',
    '/api/health', '/webhooks/outbound-voice/gateway', '/webhooks/whatsapp?debug=1']) {
    assert.equal((await send(route)).status, 404);
  }
  assert.equal((await fetch(base + '/webhooks/whatsapp')).status, 405);
  assert.equal((await send('/webhooks/whatsapp', { headers: { 'Content-Type':'application/json' } })).status, 401);
  assert.equal((await send('/webhooks/whatsapp', { body: 'a'.repeat(65537) })).status, 413);
  const response = await send('/webhooks/whatsapp', { headers: { ...headers, 'X-Forwarded-For': '192.0.2.3',
    Cookie: 'private', Authorization: 'Bearer private' } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  assert.equal(observed.length, 1);
  assert.deepEqual(observed[0].bytes, bytes);
  assert.equal(observed[0].headers['x-webhook-signature'], signature);
  assert.equal(observed[0].headers['x-webhook-event'], 'message.status');
  for (const name of ['x-forwarded-for','authorization','cookie']) assert.equal(observed[0].headers[name], undefined);
});

test('held WhatsApp previews a verified committed booking and releases it at most once', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-held-whatsapp-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outbox = path.join(directory, 'codes');
  fs.mkdirSync(outbox, { mode: 0o700 });
  const filename = path.join(directory, 'synthetic-mobile.sqlite');
  const recipient = '+12025550255';
  const env = { CITYHEALTH_DATABASE_PATH: filename, CITYHEALTH_MOBILE_VERIFICATION: 'synthetic',
    CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX: outbox, CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: recipient,
    CITYHEALTH_DEV_WHATSAPP_HOLD: 'true', CITYHEALTH_SCRIBE_ENABLED: 'false' };
  const definition = { body: 'Hi {{1}}. Booking {{2}} with {{3}} on {{4}} at {{5}}. {{6}}.',
    parameters: ['patientName','bookingId','doctorName','appointmentDate','appointmentTime','consultationType'] };
  const f = await fixture(t, { filename, starts: Math.ceil(Date.now() / 1800000) * 1800000 + 3600000,
    extraTemplates: { cityhealth_appointment_confirmation: definition }, env });
  assert.throws(() => loadConfig({ ...env, CITYHEALTH_MOBILE_VERIFICATION: 'off' }));
  const policy = await f.request('/auth/mobile', null);
  const password = 'Synthetic acceptance test password';
  const { challengeId } = await f.request('/auth/register/start', null, { name:'Held Fixture', mobile: recipient,
    password, confirmPassword: password, terms:true, termsVersion:policy.termsVersion,
    whatsapp:true, whatsappPolicy:policy.whatsappPolicy }, 202);
  const codeFile = path.join(outbox, challengeId);
  const deliveryDeadline = Date.now() + 3000;
  while (!fs.existsSync(codeFile) && Date.now() < deliveryDeadline) await delay(25);
  assert.ok(fs.existsSync(codeFile), 'The synthetic OTP writer did not produce the challenge file');
  const code = fs.readFileSync(codeFile, 'utf8');
  await f.request('/auth/register/verify', null, { challengeId, code }, 201);
  const cookie = await f.request('/auth/login', null, { username:recipient, password });
  const { code: challenge } = await f.request('/patients/me/whatsapp/verification', cookie, {});
  await f.webhook({ message: { from: '12025550256', id: 'wamid.wrong', type: 'text', text: { body: challenge } } });
  assert.equal((await f.request('/patients/me/notification-readiness', cookie)).whatsappVerified, false);
  await f.webhook({ message: { from: recipient.slice(1), id: 'wamid.correct', type: 'text', text: { body: challenge } } });
  assert.equal((await f.request('/patients/me/notification-readiness', cookie)).whatsappVerified, true);
  const at = f.appointment.startsAt + 1800000;
  f.store.appointments.addSlots(null, f.actors.doctor, [at]);
  const [slot] = f.store.appointments.available(f.actors.doctor, at, at + 1);
  const { appointment } = await f.request('/appointments', cookie, { slotId: slot.id }, 201);
  await f.wa.tick();
  assert.equal(f.eventFor(appointment.id, 'confirmation').state, 'queued');
  assert.equal(f.sends.length, 0);
  const preview = await f.wa.reviewConfirmation(appointment.id);
  assert.equal(preview.recipient, '•••• 0255');
  assert.match(preview.message, new RegExp(appointment.id));
  assert.doesNotMatch(JSON.stringify(preview), /12025550255/);
  await assert.rejects(f.wa.releaseConfirmation(appointment.id,'0'.repeat(64)), /changed/);
  assert.equal(f.sends.length, 0);
  const results = await Promise.allSettled([
    f.wa.releaseConfirmation(appointment.id, preview.fingerprint), f.wa.releaseConfirmation(appointment.id, preview.fingerprint),
  ]);
  assert.equal(results.filter(result => result.status==='fulfilled').length, 1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.eventFor(appointment.id,'confirmation').state, 'accepted');
  assert.equal(f.eventFor(f.appointment.id,'confirmation').state, 'queued');
  const signedReceipt = await f.webhook({ status: { recipient_id: recipient.slice(1), status:'delivered' } });
  assert.equal(signedReceipt, 200);
  assert.equal(f.eventFor(appointment.id,'confirmation').state, 'delivered');
});

test('isolated demo registers without OTP and keeps destination authorization separate from ownership', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-demo-whatsapp-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outbox = path.join(directory, 'codes');
  fs.mkdirSync(outbox, { mode: 0o700 });
  const filename = path.join(directory, 'synthetic-mobile.sqlite');
  const recipient = '+12025550255';
  const reserved = '+12025550135';
  const env = { CITYHEALTH_DATABASE_PATH: filename, CITYHEALTH_MOBILE_VERIFICATION: 'demo',
    CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX: outbox, CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: recipient,
    CITYHEALTH_DEV_WHATSAPP_HOLD: 'true', CITYHEALTH_SCRIBE_ENABLED: 'false' };
  const definition = { body: 'Hi {{1}}. Booking {{2}} with {{3}} on {{4}} at {{5}}. {{6}}.',
    parameters: ['patientName','bookingId','doctorName','appointmentDate','appointmentTime','consultationType'] };
  const f = await fixture(t, { filename, extraTemplates: { cityhealth_appointment_confirmation: definition }, env });
  const { db } = f.store;
  const { mobile } = f.app.locals;
  assert.throws(() => loadConfig({ ...env, NODE_ENV:'production', ALLOWED_ORIGINS:'https://example.com' }));
  assert.throws(() => loadConfig({ ...env, HOST:'0.0.0.0', CITYHEALTH_WHATSAPP_DATA_KEY:'d'.repeat(64) }));
  assert.throws(() => loadConfig({ ...env, CITYHEALTH_DEV_WHATSAPP_HOLD:'false', CITYHEALTH_WHATSAPP_ENABLED:'true',
    CITYHEALTH_WHATSAPP_DATA_KEY:'d'.repeat(64) }));
  const policy = await f.request('/auth/mobile', null);
  assert.equal(policy.demo, true);
  assert.equal(policy.verificationAvailable, false);
  const password = 'Synthetic demo acceptance password';
  const body = { name:'Synthetic Patient', mobile:'+1 (202) 555-0255', password, confirmPassword:password,
    terms:true, termsVersion:policy.termsVersion };
  await f.request('/auth/register/start', null, body, 404);
  await f.request('/auth/recovery/start', null, { mobile:recipient }, 404);
  await f.request('/auth/recovery/verify', null, {}, 404);
  await f.request('/auth/register', null, { ...body, mobile:'+12025550256' }, 400);
  await f.request('/auth/register', null, { ...body, whatsapp:true }, 400);
  await f.request('/auth/register', null, body, 201);
  await f.request('/auth/register', null, { ...body, mobile:recipient }, 409);
  assert.deepEqual(fs.readdirSync(outbox), []);
  assert.equal(db.get('SELECT count(*) AS count FROM mobile_verification_challenges').count, 0);
  await f.request('/auth/login', null, { username:recipient, password:'incorrect' }, 401);
  const cookie = await f.request('/auth/login', null, { username:recipient, password });
  const profile = () => f.request('/patients/me/contact', cookie);
  const contact = '/patients/me/contact';
  const { user: patient } = await f.request('/auth/session', cookie);
  assert.match(f.store.accounts.patient(patient.id).mrn, /^MRN-/);
  assert.equal((await profile()).mobileVerified, false);
  assert.equal((await profile()).whatsappVerified, false);
  assert.equal((await profile()).whatsappConsent, false);
  assert.equal((await profile()).voiceConsent, false);
  assert.equal((await profile()).authorizedTestDestination, true);
  assert.equal((await f.request('/auth/session', f.cookies.patient)).user.id, f.actors.patient);
  await f.request('/patients/me/whatsapp/verification', cookie, {}, 404);

  let slotNumber = 0;
  async function book(session = cookie) {
    const at = f.appointment.startsAt + ++slotNumber * 1800000;
    f.store.appointments.addSlots(null, f.actors.doctor, [at]);
    const [slot] = f.store.appointments.available(f.actors.doctor, at, at + 1);
    return (await f.request('/appointments', session, { slotId:slot.id }, 201)).appointment;
  }
  const withoutConsent = await book();
  await assert.rejects(f.wa.reviewConfirmation(withoutConsent.id));
  const preference = (optedIn, session = cookie) => f.request(contact + '/consent', session,
    { channel:'whatsapp', optedIn, policy:policy.whatsappPolicy });
  await preference(true);
  await f.request(contact + '/consent', cookie, { channel:'voice', optedIn:true,
    policy:policy.voicePolicy, language:(await profile()).voiceLanguage });
  assert.equal((await profile()).voiceConsent, true);
  assert.equal((await profile()).voiceVerified, false);
  assert.equal((await profile()).heldWhatsAppAuthorized, true);

  db.run("UPDATE whatsapp_contacts SET challenge_hash='obsolete',challenge_until=? WHERE patient_id=?", f.clock() + 60_000, patient.id);
  mobile.invalidateDemoChallenges();
  assert.equal(db.get('SELECT challenge_hash FROM whatsapp_contacts WHERE patient_id=?', patient.id).challenge_hash, null);
  const first = await book();
  const preview = await f.wa.reviewConfirmation(first.id);
  assert.equal(preview.verified, false);
  assert.equal(preview.authorizedTestDestination, true);
  assert.equal(preview.recipient, '•••• 0255');
  assert.match(preview.message, new RegExp(first.id));
  assert.equal(f.wa.confirmationStatus(first), 'held_for_review');
  await f.wa.tick();
  await assert.rejects(f.wa.releaseConfirmation(first.id, '0'.repeat(64)));
  assert.equal(f.sends.length, 0);
  const deliveries = await Promise.allSettled([f.wa.releaseConfirmation(first.id, preview.fingerprint),
    f.wa.releaseConfirmation(first.id, preview.fingerprint)]);
  assert.equal(deliveries.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(f.sends.length, 1);
  assert.equal(f.eventFor(first.id, 'confirmation').state, 'accepted');
  assert.equal(await f.webhook({ status:{ recipient_id:recipient.slice(1), status:'delivered' } }), 200);
  assert.equal(f.eventFor(first.id, 'confirmation').state, 'delivered');

  const second = await book();
  const secondPreview = await f.wa.reviewConfirmation(second.id);
  const stop = { from:recipient.slice(1), id:'wamid.stop', type:'text', text:{ body:'STOP' } };
  assert.equal(await f.webhook({ message:stop, badSignature:true }), 401);
  assert.equal((await profile()).whatsappConsent, true);
  assert.equal(await f.webhook({ message:stop }), 200);
  assert.equal((await profile()).whatsappConsent, false);
  assert.equal((await profile()).voiceConsent, true);
  await assert.rejects(f.wa.releaseConfirmation(second.id, secondPreview.fingerprint));
  assert.equal(f.sends.length, 1);

  await preference(true);
  const beforeChange = await book();
  const beforeChangeReview = await f.wa.reviewConfirmation(beforeChange.id);
  await f.request(contact + '/mobile', cookie, { mobile:reserved, currentPassword:password }, 204);
  await f.request(contact, cookie, undefined, 401);
  const newCookie = await f.request('/auth/login', null, { username:reserved, password });
  const changed = await f.request(contact, newCookie);
  assert.equal(changed.mobileVerified, false);
  assert.equal(changed.authorizedTestDestination, false);
  assert.equal(changed.whatsappConsent, false);
  assert.equal(changed.voiceConsent, false);
  await assert.rejects(f.wa.releaseConfirmation(beforeChange.id, beforeChangeReview.fingerprint));
  await preference(true, newCookie);
  const nonAllowlisted = await book(newCookie);
  await assert.rejects(f.wa.reviewConfirmation(nonAllowlisted.id));
  assert.equal(f.sends.length, 1);
  const newPassword = 'Updated synthetic demo password';
  await f.request('/auth/password', newCookie, { currentPassword:'incorrect', newPassword }, 401);
  await f.request('/auth/password', newCookie, { currentPassword:password, newPassword }, 204);
  await f.request('/auth/login', null, { username:reserved, password }, 401);
  await f.request('/auth/login', null, { username:reserved, password:newPassword });
});

test('held retry preserves the rejection, requires a retry-specific approval and bars uncertain outcomes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-whatsapp-retry-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const outbox = path.join(directory,'codes');
  fs.mkdirSync(outbox,{mode:0o700});
  const filename = path.join(directory,'synthetic-mobile.sqlite');
  const recipient = '+12025550255';
  const logs = [];
  const f = await fixture(t,{filename,env:{CITYHEALTH_DATABASE_PATH:filename,CITYHEALTH_MOBILE_VERIFICATION:'demo',
    CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX:outbox,CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS:recipient,
    CITYHEALTH_DEV_WHATSAPP_HOLD:'true',CITYHEALTH_SCRIBE_ENABLED:'false'},
    logger:{error(){},warn(message,fields){logs.push({message,fields});},info(message,fields){logs.push({message,fields});}},
    extraTemplates:{cityhealth_appointment_confirmation:{body:'Booking {{1}}.',parameters:['bookingId']}},
    send:(_body,n)=> n===1 ? Response.json({error:{code:132000,error_subcode:42,message:'private '+recipient}},{status:400}) :
      n===2 ? Response.json({id:'vobiz-retry',meta_message_id:'wamid.retry',status:'read'},
        {status:201,headers:{'X-Vobiz-Request-Id':'1140ec39-e3d1-4d5a-b04b-8f0265f798ad'}}) :
      n===3 ? Response.json({error:'ambiguous'},{status:503}) : Response.json({error:'invalid'},{status:400}),
  });
  const policy = await f.request('/auth/mobile',null);
  const password = 'Synthetic held retry password';
  await f.request('/auth/register',null,{name:'Synthetic Patient',mobile:recipient,password,
    confirmPassword:password,terms:true,termsVersion:policy.termsVersion},201);
  const cookie = await f.request('/auth/login',null,{username:recipient,password});
  await f.request('/patients/me/contact/consent',cookie,{channel:'whatsapp',optedIn:true,policy:policy.whatsappPolicy});
  async function book(offset) {
    const at = f.appointment.startsAt + offset;
    f.store.appointments.addSlots(null,f.actors.doctor,[at]);
    const [slot] = f.store.appointments.available(f.actors.doctor,at,at+1);
    return (await f.request('/appointments',cookie,{slotId:slot.id},201)).appointment.id;
  }
  const booking = await book(1800000);
  const first = await f.wa.reviewConfirmation(booking);
  await assert.rejects(f.wa.reviewConfirmation(booking,{retry:true}));
  assert.equal((await f.wa.releaseConfirmation(booking,first.fingerprint)).state,'failed');
  const event = f.eventFor(booking,'confirmation');
  assert.equal(event.attempt_count,1);
  assert.deepEqual(logs[0].fields,{httpStatus:400,providerCode:'132000',providerSubcode:'42',
    providerMessage:'Meta reported a template parameter count mismatch.',requestId:null,vobizRequestId:null,
    template:'cityhealth_appointment_confirmation',language:'en_US',parameterCount:1,recipient:'•••• 0255',
    eventId:event.id,attemptCount:1});
  assert.doesNotMatch(JSON.stringify(logs),/private|12025550255/);
  const retry = await f.wa.reviewConfirmation(booking,{retry:true});
  assert.equal(retry.message,first.message);
  assert.equal(retry.priorAttemptCount,1);
  await assert.rejects(f.wa.releaseConfirmation(booking,first.fingerprint,{retry:true}));
  await assert.rejects(f.wa.releaseConfirmation(booking,retry.fingerprint));
  const results = await Promise.allSettled([
    f.wa.releaseConfirmation(booking,retry.fingerprint,{retry:true}),
    f.wa.releaseConfirmation(booking,retry.fingerprint,{retry:true}),
  ]);
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);
  assert.equal(f.sends.length,2);
  assert.deepEqual(f.store.db.all('SELECT number,result FROM whatsapp_attempts WHERE event_id=? ORDER BY number',event.id)
    .map(row=>[row.number,row.result]),[[1,'provider_rejected'],[2,'read']]);
  assert.equal(f.eventFor(booking,'confirmation').state,'read');
  assert.equal(f.eventFor(booking,'confirmation').provider_id,'vobiz-retry');
  assert.equal(f.eventFor(booking,'confirmation').meta_id,'wamid.retry');
  assert.equal(logs[1].fields.vobizRequestId,'1140ec39-e3d1-4d5a-b04b-8f0265f798ad');
  assert.equal(logs[1].fields.httpStatus,201);
  assert.equal(logs[1].fields.providerStatus,'read');
  assert.doesNotMatch(JSON.stringify(logs),/vobiz-retry|wamid.retry|12025550255/);
  assert.equal(await f.webhook({status:{id:'wamid.retry',recipient_id:recipient.slice(1),status:'sent'}}),200);
  assert.equal(f.eventFor(booking,'confirmation').state,'read');
  await assert.rejects(f.wa.reviewConfirmation(booking,{retry:true}));
  f.advance(2000);
  const uncertain = await book(3600000);
  const review = await f.wa.reviewConfirmation(uncertain);
  assert.equal((await f.wa.releaseConfirmation(uncertain,review.fingerprint)).state,'unknown');
  await assert.rejects(f.wa.reviewConfirmation(uncertain,{retry:true}));
  const withReceipt = await book(5400000);
  const pending = await f.wa.reviewConfirmation(withReceipt);
  assert.equal((await f.wa.releaseConfirmation(withReceipt,pending.fingerprint)).state,'failed');
  const possibleRetry = await f.wa.reviewConfirmation(withReceipt,{retry:true});
  assert.equal(await f.webhook({status:{id:'wamid.unlinked',recipient_id:recipient.slice(1),status:'sent'}}),200);
  assert.equal(f.eventFor(withReceipt,'confirmation').state,'failed');
  await assert.rejects(f.wa.releaseConfirmation(withReceipt,possibleRetry.fingerprint,{retry:true}));
  await f.wa.tick();
  assert.equal(f.sends.length,4);
});

test('transactional demo sends confirmation, reschedule and cancellation once and isolates historical events', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-automatic-confirmation-'));
  t.after(() => fs.rmSync(folder, {recursive:true,force:true}));
  const outbox = path.join(folder,'codes');
  fs.mkdirSync(outbox,{mode:0o700});
  const filename = path.join(folder,'synthetic-mobile.sqlite');
  const recipient = '+12025550255';
  const starts = Date.UTC(2030,5,5,7,30);
  const from = starts - 30000;
  const env = { PORT:'3002', CITYHEALTH_DATABASE_PATH:filename, CITYHEALTH_MOBILE_VERIFICATION:'demo',
    CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX:outbox, CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS:recipient,
    CITYHEALTH_DEV_WHATSAPP_HOLD:'true', CITYHEALTH_SCRIBE_ENABLED:'false',
    CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_FROM:new Date(from).toISOString(), CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_LIMIT:'3',
    VOBIZ_TEMPLATE_APPOINTMENT_CONFIRMATION_LANGUAGE:'en', VOBIZ_TEMPLATE_APPOINTMENT_RESCHEDULED_LANGUAGE:'en',
    VOBIZ_TEMPLATE_APPOINTMENT_CANCELLED_LANGUAGE:'en' };
  const name = 'cityhealth_appointment_confirmation';
  const definitions = Object.fromEntries(Object.entries(require('../.env.whatsapp-template-review.json').templates)
    .filter(([key]) => [name,'cityhealth_appointment_rescheduled','cityhealth_appointment_cancelled'].includes(key))
    .map(([key,value]) => [key,value.definition]));
  const f = await fixture(t,{filename,env,starts,extraTemplates:definitions});
  assert.throws(() => loadConfig({...env,PORT:'3000',CITYHEALTH_WHATSAPP_DATA_KEY:'d'.repeat(64)}), /isolated held demo/);
  const { registry } = require('../scripts/phase6-fixture');
  const { randomUUID } = require('node:crypto');
  f.setRegistry(registry('approved',definitions).map(row=>({...row,language:'en'})));
  const policy = await f.request('/auth/mobile',null);
  const password = 'Synthetic automatic acceptance password';
  await f.request('/auth/register',null,{name:'Synthetic Patient',mobile:recipient,password,confirmPassword:password,
    terms:true,termsVersion:policy.termsVersion},201);
  const cookie=await f.request('/auth/login',null,{username:recipient,password});
  const {user}=await f.request('/auth/session',cookie);
  const consent = optedIn => f.request('/patients/me/contact/consent',cookie,
    { channel:'whatsapp', optedIn, policy:policy.whatsappPolicy });
  await consent(true);
  let offset=0;
  function book(method) {
    const at=starts+(++offset)*1800000;
    f.store.appointments.addSlots(null,f.actors.doctor,[at]);
    const [slot]=f.store.appointments.available(f.actors.doctor,at,at+1);
    return f.store.appointments.reserve(user,slot.id,()=>{},null,{id:randomUUID(),doctorId:f.actors.doctor,startsAt:at,method});
  }
  const older=book('voice');
  await f.wa.tick();
  assert.equal(f.sends.length,0);
  f.advance(31000);
  const withdrawn=book('voice');
  await consent(false);
  await f.wa.tick();
  assert.equal(f.sends.length,0);
  assert.equal(f.eventFor(withdrawn.id,'confirmation').state,'skipped');
  f.advance(1000);
  await consent(true);
  const fresh=book('voice');
  assert.equal(f.eventFor(fresh.id,'confirmation').state,'queued');
  assert.equal(f.sends.length,0);
  await Promise.all([f.wa.tick(), f.wa.tick()]);
  await f.wa.tick();
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0].to,recipient);
  assert.equal(f.sends[0].template.components[0].parameters[1].text,fresh.id);
  assert.equal(f.eventFor(fresh.id,'confirmation').state,'accepted');
  assert.equal(f.eventFor(fresh.id,'confirmation').attempt_count,1);
  assert.equal(f.eventFor(older.id,'confirmation').state,'skipped');
  await f.webhook({status:{id:'wamid.unrelated-diagnostic',recipient_id:recipient.slice(1),status:'read'}});
  assert.equal(f.eventFor(fresh.id,'confirmation').state,'accepted');
  const eventId=randomUUID();
  const receipt = status => ({status:{recipient_id:recipient.slice(1),status}, eventId});
  assert.equal(await f.webhook(receipt('sent')),200);
  assert.equal(f.eventFor(fresh.id,'confirmation').state,'sent');
  assert.equal(await f.webhook(receipt('read')),200);
  assert.equal(f.eventFor(fresh.id,'confirmation').state,'sent');
  for (const status of ['delivered','read']) {
    assert.equal(await f.webhook({status:{recipient_id:recipient.slice(1),status}}),200);
    assert.equal(f.eventFor(fresh.id,'confirmation').state,status);
  }
  assert.equal(f.sends.length,1);
  f.store.appointments.addSlots(null,f.actors.doctor,[fresh.startsAt+1800000]);
  const [next]=f.store.appointments.available(f.actors.doctor,fresh.startsAt+1800000,fresh.startsAt+1800001);
  const change='/appointments/'+fresh.id;
  await f.request(change+'/reschedule',cookie,{slotId:next.id});
  await f.request(change+'/reschedule',cookie,{slotId:next.id});
  assert.equal(f.sends.length,1);
  const preview=await f.wa.reviewConfirmation(fresh.id,{kind:'rescheduled'});
  assert.match(preview.message,/Previous time: 14:30 GMT\+5:30[\s\S]*New time: 15:00 GMT\+5:30/);
  assert.equal(f.eventFor(fresh.id,'rescheduled').attempt_count,0);
  f.config.whatsapp.demoTransactionStop=true;
  await f.wa.tick();
  assert.equal(f.sends.length,1);
  f.config.whatsapp.demoTransactionStop=false;
  await f.wa.tick();
  assert.equal(f.sends.length,2);
  assert.deepEqual(f.sends[1].template.components[0].parameters.map(part=>part.text),
    [fresh.patientName,fresh.id,fresh.doctorName,'5 Jun 2030','14:30 GMT+5:30','5 Jun 2030','15:00 GMT+5:30','Online consultation']);
  await f.request(change+'/cancel',cookie,{});
  assert.equal(f.sends.length,2);
  await f.wa.tick();
  assert.equal(f.sends.length,3);
  assert.equal(f.sends[2].template.name,'cityhealth_appointment_cancelled');
  for (const kind of ['rescheduled','cancelled']) {
    const event=f.eventFor(fresh.id,kind);
    assert.equal(event.state,'accepted');
    assert.equal(event.attempt_count,1);
    for (const status of ['sent','delivered','read']) {
      assert.equal(await f.webhook({status:{id:event.meta_id,recipient_id:recipient.slice(1),status}}),200);
      assert.equal(f.eventFor(fresh.id,kind).state,status);
    }
  }
  const dashboard=await f.request('/patients/me/whatsapp',cookie);
  assert.deepEqual(dashboard.messages.filter(row=>row.bookingId===fresh.id).map(row=>[row.kind,row.state]),
    [['cancelled','read'],['rescheduled','read'],['confirmation','read']]);
  const additional=book('voice');
  await f.wa.tick();
  assert.equal(f.eventFor(additional.id,'confirmation').attempt_count,0);
  assert.equal(f.sends.length,3);
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM audit_events WHERE event='whatsapp_demo_transaction_attempt'").n,3);
  f.config.whatsapp.demoTransactionWindow.limit=4;
  f.advance(30*60000);
  await f.wa.tick();
  assert.equal(f.eventFor(additional.id,'confirmation').attempt_count,0);
  assert.equal(f.sends.length,3);
});
