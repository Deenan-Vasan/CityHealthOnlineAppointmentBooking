'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { fixture, phone, registry } = require('../scripts/phase6-fixture');
const { content } = require('../scripts/phase5-fixture');

test('WhatsApp opt-in keeps a number pending until a matching signed challenge, and withdrawal removes the destination', async t => {
  const f = await fixture(t);
  await f.profile({ number: phone, policy: f.config.whatsapp.policy }, 400);
  await f.optIn('2025550123', 400);
  await f.profile(undefined, 403, 'doctor');
  assert.equal((await f.optIn()).state, 'pending');
  assert.equal(f.repo.contact(f.actors.patient).phone_sealed.includes(phone), false);
  const { code, link } = await f.challenge();
  assert.equal(new URL(link).search, '');
  const send = (from, options = {}) => f.webhook({ message: { id: 'wamid.verify', from, type: 'text', text: { body: code } }, ...options });
  assert.equal(await send('12025550111'), 200);
  assert.equal(await send(phone.slice(1), { receiver: '1111' }), 200);
  assert.equal(await send(phone.slice(1), { badSignature: true }), 401);
  assert.equal(await send(phone.slice(1), { wrongHeader: true }), 400);
  assert.equal((await f.profile()).state, 'pending');
  assert.equal(await send(phone.slice(1)), 200);
  assert.equal((await f.profile()).state, 'verified');
  const next = await f.profile({ optedIn: false });
  assert.equal(next.state, 'withdrawn');
  assert.equal(f.repo.contact(f.actors.patient).phone_sealed, null);
  await send(phone.slice(1));
  assert.equal((await f.profile()).state, 'withdrawn');
  assert.deepEqual(f.store.db.all('SELECT action FROM whatsapp_consent_history ORDER BY id').map(row => row.action),
    ['opted_in', 'verified', 'withdrawn']);
});

test('an inbound STOP only withdraws consent for its verified sender', async t => {
  const f = await fixture(t);
  await f.verify();
  const item = { id: 'wamid.stopped', type: 'text', text: { body: 'STOP' } };
  await f.webhook({ message: { ...item, from: '12025550111' } });
  assert.equal((await f.profile()).state, 'verified');
  await f.webhook({ message: { ...item, from: phone.slice(1) } });
  assert.equal((await f.profile()).state, 'withdrawn');
});

test('disabled and unverified configurations never contact Vobiz', async t => {
  const disabled = await fixture(t, { disabled: true });
  assert.equal((await disabled.profile()).enabled, false);
  await disabled.optIn(phone, 503);
  await disabled.wa.tick();
  assert.equal(disabled.calls.length, 0);
  assert.equal(await disabled.webhook({ status: { status: 'sent' } }), 404);
  const f = await fixture(t, { liveMock: true });
  await f.optIn();
  const booking = await f.newBooking();
  await f.wa.tick();
  assert.equal(f.eventFor(booking.id, 'confirmation').reason, 'no_consent');
  assert.equal(f.calls.length, 0);
});

test('transactional booking, reschedule and cancellation queue events and invalidate obsolete reminders', async t => {
  const f = await fixture(t);
  await f.verify();
  const booking = await f.newBooking();
  const terms = { kind: 'reminder', bookingId: booking.id, dueAt: f.clock() + 10000, idempotencyKey: 'fixture' };
  const reminder = f.wa.enqueueReminder(terms);
  assert.equal(f.wa.enqueueReminder(terms), reminder);
  const moved = await f.newBooking(booking.id, 3600000);
  assert.equal(f.eventFor(booking.id, 'confirmation').state, 'superseded');
  assert.equal(f.eventFor(booking.id, 'reminder').state, 'superseded');
  assert.equal(f.eventFor(moved.id, 'rescheduled').state, 'queued');
  await f.request('/appointments/' + moved.id + '/cancel', f.cookies.patient, {});
  assert.equal(f.eventFor(moved.id, 'rescheduled').state, 'superseded');
  await f.wa.tick();
  await f.wa.tick();
  const event = f.eventFor(moved.id, 'cancelled');
  assert.equal(event.state, 'dry_run');
  assert.equal(event.attempt_count, 1);
  assert.equal(f.calls.length, 0);
  assert.throws(() => f.wa.enqueueReminder(terms));
});

test('a failed booking transaction cannot leave a queued confirmation', async t => {
  const f = await fixture(t);
  const before = f.store.db.get('SELECT count(*) AS n FROM whatsapp_events').n;
  f.store.db.transaction(() => {
    f.store.db.run(`CREATE TRIGGER fixture_rollback AFTER INSERT ON appointment_history WHEN NEW.action='booked'
      BEGIN SELECT raise(ABORT,'synthetic write failure'); END;`);
  });
  const start = f.appointment.startsAt + 1800000;
  f.store.appointments.addSlots(null, f.actors.doctor, [start]);
  const slot = f.store.appointments.available(f.actors.doctor, start, start + 1)[0];
  await f.request('/appointments', f.cookies.patient, { slotId: slot.id }, 500);
  assert.equal(f.store.db.get('SELECT count(*) AS n FROM whatsapp_events').n, before);
  assert.equal(f.store.appointments.available(f.actors.doctor, start, start + 1).length, 1);
});

test('approved template sends map reviewed fields and preserve accepted status independently of delivery', async t => {
  const f = await fixture(t, { liveMock: true });
  await f.verify();
  const booking = await f.newBooking();
  await Promise.all([f.wa.tick(), f.wa.tick()]);
  await f.wa.tick();
  assert.equal(f.sends.length, 1);
  const body = f.sends[0];
  assert.equal(body.to, phone);
  assert.equal(body.template.name, 'cityhealth_appointment_confirmation');
  assert.deepEqual(body.template.language, { code: 'en_US' });
  assert.equal(Object.hasOwn(body.template, 'category'), false);
  assert.equal(body.template.components[0].parameters[0].text, booking.id);
  assert.equal(body.template.components[0].parameters[1].text, booking.doctorName);
  assert.equal(body.template.components[0].parameters[4].text, 'https://appointments.cityhealth-fixtures.com/dashboard');
  assert.doesNotMatch(JSON.stringify(body), /MRN|grant|rtcToken/);
  assert.equal(f.eventFor(booking.id, 'confirmation').state, 'accepted');
  assert.equal(f.eventFor(booking.id, 'confirmation').provider_id, 'vobiz-1');
  assert.equal(f.eventFor(booking.id, 'confirmation').meta_id, 'wamid.1');
  assert.equal(f.calls[1][1].headers['X-Auth-ID'], 'MA_SYNTHETIC');
});

test('provider approval, utility category and exact reviewed components are all required', async t => {
  const f = await fixture(t, { liveMock: true, approval: 'pending' });
  await f.verify();
  const first = await f.newBooking();
  await f.wa.tick();
  assert.equal(f.eventFor(first.id, 'confirmation').reason, 'template_unavailable');
  const updated = registry();
  updated[0].components[0].text += ' Edited after review.';
  f.setRegistry(updated);
  f.advance(61000);
  const second = await f.newBooking(null, 3600000);
  await f.wa.tick();
  assert.equal(f.eventFor(second.id, 'confirmation').state, 'skipped');
  assert.equal(f.sends.length, 0);
  await f.request('/admin/whatsapp/templates/sync', f.cookies.doctor, {}, 403);
  const list = await f.wa.getTemplates(true);
  assert.equal(list.length, 7);
  assert.equal(list[0].eligible, false);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/Template/Sync/')).length, 1);
});

test('the transactional clinical outbox queues only an approved generic summary alert', async t => {
  const f = await fixture(t, { liveMock: true });
  await f.verify();
  await f.activate();
  await f.complete();
  await f.doc('doctor', '/revisions', { version: 0, note: { ...content, chiefComplaint: 'Synthetic confidential note' }, flags: [] });
  assert.equal(f.eventFor(f.appointment.id, 'summary'), undefined);
  await f.doc('doctor', '/approve', { version: 1, confirmed: true }, 204);
  assert.equal(f.eventFor(f.appointment.id, 'summary').state, 'queued');
  await f.wa.tick();
  const template = f.sends.at(-1).template;
  assert.equal(template.name, 'cityhealth_consultation_summary');
  assert.deepEqual(template.components[0].parameters, [{ type: 'text', text: 'https://appointments.cityhealth-fixtures.com/dashboard' }]);
  assert.doesNotMatch(JSON.stringify(f.sends.at(-1)), /Synthetic confidential note|MRN/);
});

test('only explicit rate-limit failures are retried and ambiguous sends are not replayed', async t => {
  const f = await fixture(t, { liveMock: true, send: (_body, number) => {
    if (number === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } });
    return new Response(null, { status: 503 });
  } });
  await f.verify();
  const booking = await f.newBooking();
  await f.wa.tick();
  let item = f.eventFor(booking.id, 'confirmation');
  assert.equal(item.state, 'queued');
  assert.equal(item.due_at, f.clock() + 60000);
  await f.wa.tick();
  assert.equal(f.sends.length, 1);
  f.advance(61000);
  await f.wa.tick();
  item = f.eventFor(booking.id, 'confirmation');
  assert.equal(item.state, 'unknown');
  assert.equal(item.attempt_count, 2);
  f.advance(120000);
  await f.wa.tick();
  assert.equal(f.sends.length, 2);
  assert.deepEqual(f.store.db.all('SELECT result FROM whatsapp_attempts ORDER BY number').map(row => row.result),
    ['rate_limited', 'outcome_unknown']);
});

test('signed delivery receipts buffer early arrivals and deduplicate or ignore status regression', async t => {
  const f = await fixture(t, { liveMock: true });
  await f.verify();
  const booking = await f.newBooking();
  const key = randomUUID();
  await f.webhook({ status: { status: 'delivered' }, eventId: key });
  await f.webhook({ status: { status: 'delivered' }, eventId: key });
  await f.wa.tick();
  assert.equal(f.eventFor(booking.id, 'confirmation').state, 'delivered');
  await f.webhook({ status: { status: 'read', recipient_id: '12025550111' } });
  assert.equal(f.eventFor(booking.id, 'confirmation').state, 'delivered');
  f.advance(5000);
  await f.webhook({ status: { status: 'sent' } });
  await f.webhook({ status: { status: 'failed' } });
  assert.equal(f.eventFor(booking.id, 'confirmation').state, 'delivered');
  await f.webhook({ status: { status: 'read' } });
  assert.equal(f.eventFor(booking.id, 'confirmation').state, 'read');
  assert.equal(f.store.db.get('SELECT count(*) AS n FROM whatsapp_webhooks WHERE event_id=?', key).n, 1);
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM whatsapp_delivery_history WHERE state='delivered'").n, 1);
});

test('signed quick replies require original message, opaque payload and verified destination, and never mutate appointments', async t => {
  const f = await fixture(t, { liveMock: true });
  await f.verify();
  const booking = await f.newBooking();
  await f.wa.tick();
  const components = f.sends[0].template.components;
  const reply = (payload, from = phone.slice(1), context = 'wamid.1', id = 'wamid.inbound1') => f.webhook({
    message: { id, from, context: { id: context }, type: 'button', button: { payload, text: 'Cancel Appointment' } },
  });
  const token = components[3].parameters[0].payload;
  await reply('Cancel Appointment');
  await reply(token, '12025550111');
  await reply(token, phone.slice(1), 'wamid.wrong');
  assert.equal((await f.profile()).replies.length, 0);
  await reply(token);
  await reply(token, phone.slice(1), 'wamid.1', 'wamid.new');
  assert.equal((await f.profile()).replies.length, 1);
  assert.equal((await f.profile()).replies[0].action, 'cancel');
  assert.equal(f.store.appointments.find(booking.id).status, 'scheduled');
  assert.equal((await f.profile(undefined, 200, 'otherPatient')).replies.length, 0);
  await f.profile({ optedIn: false });
  await reply(components[2].parameters[0].payload, phone.slice(1), 'wamid.1', 'wamid.afterWithdrawal');
  assert.equal(f.store.db.get('SELECT count(*) AS n FROM whatsapp_replies').n, 1);
});

test('withdrawal after queuing and a stale in-flight attempt fail closed', async t => {
  const f = await fixture(t, { liveMock: true });
  await f.verify();
  const first = await f.newBooking();
  const reserved = f.eventFor(first.id, 'confirmation');
  f.store.db.transaction(() => f.repo.startAttempt(reserved, f.repo.contact(f.actors.patient), []));
  const second = await f.newBooking(null, 3600000);
  await f.profile({ optedIn: false });
  assert.equal(f.eventFor(second.id, 'confirmation').reason, 'withdrawn');
  f.advance(120000);
  await f.wa.tick();
  assert.equal(f.eventFor(first.id, 'confirmation').state, 'unknown');
  assert.equal(f.sends.length, 0);
});
