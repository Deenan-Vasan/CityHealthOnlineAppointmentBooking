'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { setImmediate: flush } = require('node:timers/promises');
const { makeFixture, packet, content, quoted, directions } = require('../scripts/phase5-fixture');
const { createStt } = require('../backend/services/stt');
const { ground, fields } = require('../backend/services/clinical-note');

async function fixture(t, options) {
  const value = await makeFixture(options);
  t.after(() => value.close());
  return value;
}

function task(f) { return f.store.db.get('SELECT * FROM scribe_tasks'); }

test('dual versioned affirmative consent is required and refusal preserves RTC', async t => {
  const f = await fixture(t);
  await f.state('otherDoctor', '', undefined, 404);
  await f.state('patient', '/retry', {}, 403);
  await f.consent('patient', 'accepted', 400);
  const issued = await f.rtc('patient', '/join', {});
  await f.state('patient', '/consent', { grant: issued.grant, policy: f.config.scribe.policy, decision: 'accepted' }, 403);
  await f.rtc('patient', '/events', { event: 'left', grant: issued.grant });
  await Promise.all([f.join('patient'), f.join('doctor')]);
  await f.state('patient', '/consent', { grant: f.grants.patient.grant, policy: 'old', decision: 'accepted' }, 409);
  await f.consent('patient', 'declined');
  await f.consent('doctor', 'accepted');
  assert.equal(f.counters.start, 0);
  assert.equal(await f.state('patient').then(info => info.decision), 'declined');
  assert.equal((await f.rtc('doctor', '')).consultation.status, 'in_progress');
  await Promise.all([f.consent('patient', 'accepted'), f.consent('patient', 'accepted')]);
  assert.equal(f.counters.start, 1);
  assert.equal((await f.state('doctor')).status, 'running');
  assert.deepEqual(f.store.db.all('SELECT decision FROM scribe_consents ORDER BY id').map(row => row.decision),
    ['declined', 'accepted', 'accepted']);
});

test('gzip finals map to authorized speakers, deduplicate, stay ordered, and are encrypted', async t => {
  const f = await fixture(t);
  const { publisherUid } = await f.activate();
  const patientUid = f.grants.patient.uid;
  const doctorUid = f.grants.doctor.uid;
  const mixed = packet(patientUid, quoted, { results: [
    { text: quoted, offset: 400, duration: 500, isFinal: true },
    { text: 'Interim fragment', offset: 900, duration: 5, isFinal: false },
  ] });
  assert.equal((await f.relay(publisherUid, [mixed, mixed])).inserted, 1);
  assert.equal((await f.relay(publisherUid, [packet(doctorUid, directions)])).inserted, 1);
  assert.equal((await f.relay(publisherUid, [packet(doctorUid, 'A later thought', { offset: 1000, time: 20 })])).inserted, 1);
  await f.relay(publisherUid, [packet(patientUid, 'A patient cannot relay')], 403, 'patient');
  await f.relay(publisherUid + 1, [mixed], 409);
  await f.relay(publisherUid, [packet(publisherUid)], 400);
  await f.relay(publisherUid, ['e30='], 400);
  assert.doesNotMatch(JSON.stringify(f.store.db.all('SELECT * FROM scribe_segments')), /mild cough|Interim fragment/);
  await f.doc('patient', '', undefined, 403);
  await f.doc('doctor', '', undefined, 404);
  await f.complete();
  assert.equal(f.counters.stop, 1);
  const { transcript } = await f.doc('doctor');
  assert.deepEqual(transcript.map(row => [row.speakerRole, row.text, row.providerSegment]), [
    ['doctor', directions, '10:100'], ['patient', quoted, '10:400'], ['doctor', 'A later thought', '20:1000'],
  ]);
  assert.equal(transcript[1].speakerId, f.actors.patient);
  assert.equal(transcript[1].endMs, 900);
  await f.doc('otherDoctor', '', undefined, 404);
  await f.summary('patient', 404);
});

test('withdrawal blocks relay, purges transcript, and retries stopping without blocking completion', async t => {
  let failures = 1;
  const f = await fixture(t, { stop() { if (failures--) throw new Error('Mock network error'); } });
  const { publisherUid } = await f.activate();
  await f.relay(publisherUid, [packet(f.grants.patient.uid)]);
  const withdrawn = await f.consent('patient', 'withdrawn');
  assert.equal(withdrawn.publisherUid, null);
  assert.equal(f.counters.stop, 1);
  assert.equal(f.store.db.get('SELECT count(*) AS n FROM scribe_segments').n, 0);
  await f.relay(publisherUid, [packet(f.grants.patient.uid)], 409);
  await f.consent('patient', 'accepted', 409);
  await f.complete();
  await flush();
  f.advance(11000);
  await f.app.locals.scribe.tick();
  assert.equal(task(f).status, 'stopped');
  assert.ok(f.counters.stop >= 2);
  await f.doc('doctor', '/generate', { version: 0 }, 409);
});

test('a provider start timeout is reconciled by channel and stop runs after a late start', async t => {
  let release;
  const f = await fixture(t, { start: () => new Promise((_, reject) => { release = reject; }) });
  await f.activate();
  assert.equal(task(f).status, 'starting');
  await f.consent('patient', 'withdrawn');
  release(new Error('Mock disconnect after start reached Agora'));
  await flush();
  assert.ok(f.counters.find > 0);
  assert.equal(f.counters.stop, 1);
  f.advance(50000);
  await f.app.locals.scribe.tick();
  assert.equal(task(f).status, 'stopped');
  assert.equal(f.counters.start, 1);
});

test('withdrawal interrupts an in-flight status request and prioritizes the provider stop', async t => {
  const f = await fixture(t, { query: signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  await f.activate();
  f.advance(11000);
  const polling = f.app.locals.scribe.tick();
  assert.equal(f.counters.query, 1);
  await f.consent('patient', 'withdrawn');
  await polling;
  await flush();
  assert.equal(f.counters.stop, 1);
  assert.equal(task(f).status, 'stopped');
});

test('restart reconciliation stops persisted and orphaned provider jobs', async t => {
  const f = await fixture(t);
  await f.activate();
  f.store.db.run("UPDATE scribe_tasks SET provider_id=NULL,status='starting'");
  await f.restart().tick({ restart: true });
  assert.ok(f.counters.find > 0);
  assert.equal(f.counters.stop, 1);
  assert.equal([...f.agents.values()][0].status, 'STOPPED');
  assert.ok(task(f).stop_requested);
  f.advance(50000);
  await f.app.locals.scribe.tick();
  assert.equal(task(f).status, 'stopped');
});

test('authorized operator stop and grant loss stop transcription', async t => {
  const f = await fixture(t);
  await f.activate();
  await f.state('otherDoctor', '/stop', {}, 404);
  await f.state('patient', '/stop', {}, 403);
  await f.rtc('patient', '/events', { grant: f.grants.patient.grant, event: 'left' });
  assert.equal(f.counters.stop, 1);
  assert.equal((await f.rtc('doctor', '')).consultation.status, 'in_progress');
});

test('an ended provider task can be retried only by the assigned doctor, with a fresh publisher UID', async t => {
  const f = await fixture(t);
  const first = (await f.activate()).publisherUid;
  [...f.agents.values()][0].status = 'STOPPED';
  f.advance(11000);
  await f.app.locals.scribe.tick();
  assert.equal(task(f).status, 'failed');
  await f.state('otherDoctor', '/retry', {}, 404);
  await f.state('doctor', '/retry', {}, 204);
  assert.equal(f.counters.start, 2);
  assert.notEqual((await f.state('doctor')).publisherUid, first);
});

test('AI evidence is grounded and a separate reviewed doctor revision and approval unlock the patient summary', async t => {
  const f = await fixture(t);
  const { publisherUid } = await f.activate();
  await f.relay(publisherUid, [packet(f.grants.patient.uid), packet(f.grants.doctor.uid, directions)]);
  await f.complete();
  assert.equal((await f.request(f.base, f.cookies.patient)).appointment.documentation, 'pending');
  await f.doc('otherDoctor', '/generate', { version: 0 }, 404);
  await f.doc('doctor', '/generate', { version: 0 });
  assert.equal(f.counters.drafts, 1);
  const { selected } = await f.doc('doctor');
  assert.equal(selected.kind, 'ai');
  assert.equal(selected.promptVersion, 'clinical-extract-v1');
  assert.equal(selected.model, 'synthetic-model');
  assert.equal(selected.note.fields.chiefComplaint, quoted);
  assert.equal(selected.note.fields.plan, directions);
  assert.equal(selected.note.fields.assessment, 'Not documented');
  assert.deepEqual(selected.note.flags, ['symptoms', 'assessment']);
  await f.doc('doctor', '/approve', { version: 1, confirmed: true }, 409);
  await f.summary('patient', 404);
  await f.summary('otherPatient', 404);
  await f.doc('patient', '/approve', { version: 1, confirmed: true }, 403);
  await f.doc('otherDoctor', '/approve', { version: 1, confirmed: true }, 404);
  const note = { ...content, chiefComplaint: quoted, plan: directions };
  await f.doc('doctor', '/revisions', { version: 1, note, flags: ['plan'] });
  await f.doc('doctor', '/approve', { version: 2, confirmed: true }, 409);
  await f.doc('doctor', '/revisions', { version: 1, note, flags: [] }, 409);
  await f.doc('doctor', '/revisions', { version: 2, note, flags: [] });
  await f.doc('doctor', '/approve', { version: 3, confirmed: false }, 400);
  await f.doc('doctor', '/approve', { version: 3, confirmed: true }, 204);
  const approved = await f.summary('patient');
  assert.deepEqual(Object.keys(approved).sort(), ['approvedAt', 'doctor', 'fields', 'startsAt']);
  assert.deepEqual(approved.fields, note);
  assert.equal(f.store.db.get('SELECT event_type FROM clinical_outbox').event_type, 'consultation.summary_approved');
  assert.equal(f.store.db.get('SELECT approver_id FROM clinical_approvals').approver_id, f.actors.doctor);
  assert.doesNotMatch(JSON.stringify(f.store.db.all('SELECT * FROM clinical_access_events')), /mild cough|follow-up/);
  assert.equal((await f.doc('doctor', '?revision=1')).selected.kind, 'ai');
  f.advance(86400000 + 10);
  await f.signIn('doctor', 'patient');
  await f.app.locals.scribe.tick();
  assert.equal((await f.doc('doctor')).transcript.length, 0);
  assert.deepEqual((await f.summary('patient')).fields, note);
  f.advance(86400000);
  await f.signIn('doctor', 'patient');
  await f.summary('patient', 404);
  await f.app.locals.scribe.tick();
  assert.equal((await f.doc('doctor')).selected, null);
  assert.equal(f.store.db.get("SELECT count(*) AS n FROM clinical_revisions WHERE sealed_note<>''").n, 0);
});

test('provider generation failure leaves appointment history and manual review usable', async t => {
  const f = await fixture(t, { clinical: () => Response.json({}, { status: 503 }) });
  const { publisherUid } = await f.activate();
  await f.relay(publisherUid, [packet(f.grants.patient.uid)]);
  await f.complete();
  await f.doc('doctor', '/generate', { version: 0 }, 502);
  assert.equal((await f.request(f.base, f.cookies.patient)).appointment.status, 'completed');
  await f.doc('doctor', '/revisions', { version: 0, note: content, flags: [] });
  await f.doc('doctor', '/approve', { version: 1, confirmed: true }, 204);
  assert.deepEqual((await f.summary('patient')).fields, content);
});

test('withdrawal after a draft cancels pending generation and removes unapproved clinical content', async t => {
  let release;
  let generationSignal;
  const f = await fixture(t, { clinical: (_source, init) => new Promise(resolve => {
    generationSignal = init.signal;
    release = resolve;
  }) });
  const { publisherUid } = await f.activate();
  await f.relay(publisherUid, [packet(f.grants.patient.uid)]);
  await f.complete();
  await f.doc('doctor', '/revisions', { version: 0, note: content, flags: [] });
  const inFlight = f.doc('doctor', '/generate', { version: 1 }, 409);
  while (!release) await flush();
  await f.consent('patient', 'withdrawn');
  assert.equal(generationSignal.aborted, true);
  const draft = Object.fromEntries(fields.map(field => [field, []]));
  release(Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(draft) } }] }));
  await inFlight;
  const view = await f.doc('doctor');
  assert.equal(view.history.length, 0);
  assert.equal(view.transcript.length, 0);
});

test('clinical grounding rejects an excerpt that strips negation and content attributed to the wrong speaker', () => {
  const source = [{ id: 1, text: 'No fever reported.', speakerRole: 'patient' }];
  const result = Object.fromEntries(fields.map(field => [field, []]));
  result.symptoms = [{ id: 1, quote: 'fever reported.' }];
  result.examination = [{ id: 1, quote: source[0].text }];
  assert.deepEqual(ground(result, source).flags, ['symptoms', 'examination']);
  assert.equal(ground(result, source).fields.symptoms, 'Not documented');
});

test('Agora v7 adapter uses scoped Publisher token, Basic auth, join/query/leave, and channel-scoped orphan lookup', async () => {
  const calls = [];
  const room = { id: 'synthetic-room', channel: 'synthetic-channel', patient_uid: 1, doctor_uid: 2, ends_at: 10000 };
  const stt = createStt({ agora: { base: 'https://api.agora.io', appId: 'synthetic-app', customerId: 'synthetic-id',
    customerSecret: 'synthetic-secret' }, config: { languages: ['en-US'], timeout: 100 }, clock: () => 100,
  rtc: { sign(scope, actor, now) {
    assert.deepEqual(scope, { channel: room.channel, scribeUid: 101, expiresAt: 10000 });
    assert.equal(actor, 'scribe');
    assert.equal(now, 100);
    return 'synthetic-token';
  } },
  transport: async (url, init) => {
    const target = new URL(url);
    calls.push([target, init]);
    if (target.pathname.endsWith('/leave')) return new Response(null, { status: 200 });
    if (target.pathname.endsWith('/agents')) return Response.json({ data: { list: [{ agent_id: 'synthetic-agent' }] }, meta: {} });
    return Response.json({ agent_id: 'synthetic-agent', status: 'RUNNING' });
  } });
  await stt.start(room, { publisher_uid: 101 });
  await stt.query('synthetic-agent');
  assert.deepEqual(await stt.stop('synthetic-agent'), {});
  assert.equal((await stt.find(room.channel, 100)).length, 1);
  const [join, get, leave, ...list] = calls;
  assert.match(join[0].pathname, /\/api\/speech-to-text\/v1\/projects\/synthetic-app\/join$/);
  assert.equal(join[1].headers.Authorization, 'Basic ' + Buffer.from('synthetic-id:synthetic-secret').toString('base64'));
  const spec = JSON.parse(join[1].body);
  assert.deepEqual(spec.rtcConfig, { channelName: room.channel, pubBotUid: '101', pubBotToken: 'synthetic-token',
    enableJsonProtocol: true, subscribeAudioUids: ['1', '2'] });
  assert.equal(spec.captionConfig, undefined);
  assert.equal(get[1].method, 'GET');
  assert.equal(leave[1].method, 'POST');
  assert.match(leave[0].pathname, /agents\/synthetic-agent\/leave$/);
  assert.equal(list.length, 6);
  assert.ok(list.every(([url]) => url.searchParams.get('channel') === room.channel));
});
