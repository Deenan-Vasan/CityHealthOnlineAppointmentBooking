'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { openDatabase } = require('../backend/db/sqlite');
const { createStore } = require('../backend/db/store');
const { whatsappRepository } = require('../backend/db/whatsapp');
const { createConsultations } = require('../backend/services/consultations');
const { makeTemplate, templateSpec } = require('../backend/services/vobiz');
const { loadConfig } = require('../backend/config');
const { whatsappConfig } = require('../backend/config/whatsapp');

const begins = Date.UTC(2030, 5, 4, 22, 30);
const origin = 'https://appointments.cityhealth-fixtures.com';
const booking = { id: 'patient', role: 'patient' };

function seededStore(t) {
  const store = createStore({ clock: () => begins - 86400000 });
  t.after(store.close);
  const password = 'unused fixture hash';
  for (const [id, role] of [['patient','patient'], ['doctor','doctor'], ['alternate','doctor']]) {
    store.accounts.create({ id, role, username: id, displayName: 'Fixture ' + id, password });
  }
  const consultations = createConsultations({ ...store, avatarUid: 1024, clock: () => begins - 86400000 });
  return { store, consultations };
}

test('reschedule payload uses the previous slot from that event even when the doctor changes', t => {
  const { store, consultations } = seededStore(t);
  store.appointments.addSlots(null,'doctor',[begins]);
  store.appointments.addSlots(null,'alternate',[begins + 1800000,begins + 3600000]);
  const original = store.appointments.available('doctor', begins, begins+1)[0];
  const changed = store.appointments.available('alternate', begins, begins+7200000);
  const first = store.appointments.reserve(booking, original.id, consultations.prepare);
  const change = slotId => store.appointments.change(booking, first.id, {
    slotId, cancelConsultation: consultations.cancel, prepareConsultation: consultations.prepare,
  });
  change(changed[0].id);
  const appointment = change(changed[1].id);
  const events = store.db.all("SELECT * FROM whatsapp_events WHERE kind='rescheduled' ORDER BY id");
  assert.deepEqual(events.map(event => [event.previous_slot_id,event.slot_id]),
    [[original.id,changed[0].id],[changed[0].id,changed[1].id]]);
  assert.equal(events[0].state,'superseded');
  const repo = whatsappRepository(store.db, whatsappConfig({}), () => begins);
  const context = repo.payloadContext(events[1], appointment);
  assert.equal(context.previousStartsAt, begins + 1800000);
  const definition = { parameters: ['previousAppointmentDate','previousAppointmentTime','appointmentDate','appointmentTime'] };
  const payload = makeTemplate({ timeZone:'Asia/Kolkata' }, { name:'rescheduled',language:'en' }, definition, appointment, {}, undefined, context);
  assert.deepEqual(payload.components[0].parameters.map(part => part.text),
    ['5 Jun 2030','04:30 GMT+5:30','5 Jun 2030','05:00 GMT+5:30']);
  assert.throws(() => makeTemplate({ timeZone:'Asia/Kolkata' }, { name:'rescheduled',language:'en' }, definition, appointment, {}));
});

test('summary and follow-up fields come from the completed and linked consultation', t => {
  const { store, consultations } = seededStore(t);
  store.appointments.addSlots(null,'doctor',[begins,begins+86400000]);
  const [slot, next] = store.appointments.available('doctor', begins, begins+172800000);
  const first = store.appointments.reserve(booking, slot.id, consultations.prepare);
  const room = store.db.get('SELECT id,reference FROM consultations WHERE appointment_id=?', first.id);
  store.db.run("UPDATE consultations SET status='completed' WHERE id=?", room.id);
  store.appointments.finish(first.id, 'completed', null);
  const second = store.appointments.reserve(booking, next.id, consultations.prepare, first.id);
  const repo = whatsappRepository(store.db, whatsappConfig({}), () => begins);
  const context = repo.payloadContext({ kind:'summary', consultation_id:room.id, appointment_id:first.id }, first);
  assert.equal(context.consultationReference, room.reference);
  const values = { timeZone:'Asia/Kolkata',dashboardUrl:origin+'/dashboard' };
  const template = { name:'summary',language:'en' };
  const summary = { parameters:['patientName','bookingId','doctorName','consultationDate','consultationReference','dashboardUrl'] };
  const payload = makeTemplate(values, template, summary, first, {}, undefined, context);
  assert.deepEqual(payload.components[0].parameters.map(part => part.text),
    ['Fixture patient',first.id,'Fixture doctor','5 Jun 2030',room.reference,values.dashboardUrl]);
  assert.ok(!JSON.stringify(payload).includes(room.id));
  assert.equal(repo.payloadContext({ kind:'followup',patient_id:booking.id },second).previousConsultationStartsAt,begins);
  assert.equal(repo.payloadContext({ kind:'followup',patient_id:'other' },second).previousConsultationStartsAt,undefined);
  assert.throws(() => store.db.run("UPDATE consultations SET reference='another' WHERE id=?",room.id), /cannot change/);
});

test('v8 consultation records keep their internal IDs and receive stable unique references', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(),'cityhealth-consultation-migration-'));
  t.after(() => fs.rmSync(directory,{recursive:true,force:true}));
  const file = path.join(directory,'fixture.sqlite');
  const legacy = new DatabaseSync(file);
  const migrationDir = path.join(__dirname,'../backend/db/migrations');
  for (const filename of fs.readdirSync(migrationDir).sort().filter(name => /^00[1-8]-/.test(name))) {
    legacy.exec(fs.readFileSync(path.join(migrationDir,filename),'utf8'));
  }
  legacy.exec(`INSERT INTO users(id,username,display_name,role,password_hash,created_at) VALUES
      ('patient','patient','Fixture Patient','patient','fixture',1),('doctor','doctor','Fixture Doctor','doctor','fixture',1);
    INSERT INTO patients(user_id,mrn) VALUES('patient','fixture-mrn');
    INSERT INTO specialties VALUES('general','General');
    INSERT INTO doctors VALUES('doctor','general');
    INSERT INTO availability VALUES('slot','doctor',1800000,3600000);
    INSERT INTO appointments(id,patient_id,doctor_id,slot_id,starts_at,status,created_at,updated_at)
    VALUES('fixture-appointment','patient','doctor','slot',1800000,'scheduled',1,1);
    INSERT INTO consultations(id,appointment_id,channel,patient_uid,doctor_uid,agent_uid,avatar_uid,opens_at,starts_at,ends_at,status)
    VALUES('legacy-room','fixture-appointment','legacy-rtc',1,2,3,4,1,1800000,3600000,'scheduled');
    PRAGMA user_version=8`);
  legacy.close();
  let db = openDatabase(file);
  const result = db.get('SELECT id,channel,reference FROM consultations');
  assert.equal(result.id,'legacy-room');
  assert.equal(result.channel,'legacy-rtc');
  assert.match(result.reference,/^CON-1970-\d{6}$/);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
  db.close();
  db = openDatabase(file);
  assert.deepEqual(db.get('SELECT id,channel,reference FROM consultations'),result);
  db.close();
});

test('production requires an authorized public hostname and link templates fail closed without one', () => {
  for (const unsafe of ['https://localhost','https://192.168.1.4','https://cityhealth.example',
    'https://example.com','https://sample.ngrok-free.app']) {
    assert.throws(() => loadConfig({ NODE_ENV:'production', ALLOWED_ORIGINS:unsafe }), /public HTTPS/);
  }
  assert.throws(() => loadConfig({ NODE_ENV:'production', ALLOWED_ORIGINS:origin, HOST:'0.0.0.0' }), /loopback/);
  const settings = loadConfig({ NODE_ENV:'production', ALLOWED_ORIGINS:origin });
  assert.equal(settings.whatsapp.dashboardUrl,origin+'/dashboard');
  assert.equal(settings.outboundVoice.publicOrigin,origin);

  const definition = { body:'Open {{1}}',parameters:['dashboardUrl'] };
  const name = 'cityhealth_consultation_join';
  const config = whatsappConfig({ CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS:JSON.stringify({ [name]:definition }) });
  const row = { name, language:'en_US',status:'approved',category:'UTILITY',
    components:[{ type:'BODY',text:definition.body }] };
  assert.equal(templateSpec(config,config.templates.join,[row]),null);
});
