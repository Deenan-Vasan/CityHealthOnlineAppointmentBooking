'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { gzipSync } = require('node:zlib');
const { createApp } = require('../backend/app');
const { loadConfig } = require('../backend/config');
const { createStore } = require('../backend/db/store');
const { hashPassword } = require('../backend/services/auth');
const { fields } = require('../backend/services/clinical-note');

const password = 'Synthetic local consultation test password';
const fixtureActors = { patient: 'p-demo', doctor: 'd-demo', otherDoctor: 'd-other', otherPatient: 'p-other' };
const quoted = 'I have had a mild cough since yesterday.';
const directions = 'If it worsens, arrange a follow-up.';
const content = Object.fromEntries(fields.map(field => [field, 'Not documented']));
const logger = { error() {}, warn() {} };

function packet(uid, text = quoted, { final = true, offset = 100, time = 10, results } = {}) {
  return gzipSync(JSON.stringify({ transcript: {
    uid, sentenceId: time, textTs: time + 1, language: 'en-US',
    results: results || [{ text, offset, duration: 1250, isFinal: final }],
  } })).toString('base64');
}

async function makeFixture(options = {}) {
  const { otherDoctor, ...shared } = fixtureActors;
  const actors = options.admin ? { ...shared, administrator: 'synthetic-admin' } : { ...shared, otherDoctor };
  const starts = options.starts || Math.ceil(Date.now() / 1800000) * 1800000;
  let now = starts - (options.leadMs || 60000);
  const clock = () => now;
  const config = loadConfig({
    AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32), AGORA_CUSTOMER_ID: 'synthetic-user',
    AGORA_CUSTOMER_SECRET: 'synthetic-password', OPENAI_API_KEY: 'synthetic-provider', CITYHEALTH_SCRIBE_ENABLED: 'true',
    CITYHEALTH_CLINICAL_KEY: 'c'.repeat(64), CITYHEALTH_SCRIBE_TIMEOUT_MS: '1000',
    CITYHEALTH_TRANSCRIPT_DAYS: '1', CITYHEALTH_SUMMARY_DAYS: '2', ...options.env,
  });
  const store = createStore({ clock, filename: options.filename });
  const counters = { start: 0, query: 0, stop: 0, find: 0, drafts: 0 };
  const agents = new Map();
  const sttAdapter = {
    async start(room, task) {
      const id = 'mock-stt-' + ++counters.start;
      const agent = { agent_id: id, status: 'RUNNING', channel: room.channel };
      agents.set(id, agent);
      return options.start ? options.start(agent, room, task) : agent;
    },
    async stop(id) {
      counters.stop++;
      if (options.stop) await options.stop(id);
      const agent = agents.get(id);
      if (agent) agent.status = 'STOPPED';
      return { status: 'STOPPED' };
    },
    async query(id, signal) {
      counters.query++;
      if (options.query) await options.query(signal);
      return agents.get(id) || { status: 'STOPPED' };
    },
    async find(channel) {
      counters.find++;
      return [...agents.values()].filter(agent => agent.channel === channel && agent.status !== 'STOPPED');
    },
  };
  const clinicalTransport = async (_url, init) => {
    counters.drafts++;
    assert.equal(init.signal.aborted, false);
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    assert.equal(body.response_format.type, 'json_schema');
    const source = JSON.parse(body.messages[1].content);
    if (options.clinical) return options.clinical(source, init);
    const generated = Object.fromEntries(fields.map(field => [field, []]));
    const patient = source.find(row => row.text === quoted);
    const doctor = source.find(row => row.text === directions);
    if (patient) {
      generated.chiefComplaint.push({ id: patient.id, quote: patient.text });
      generated.assessment.push({ id: patient.id, quote: patient.text });
    }
    if (doctor) generated.plan.push({ id: doctor.id, quote: doctor.text });
    generated.symptoms.push({ id: -1, quote: 'Unsupported example' });
    return Response.json({ model: 'synthetic-model', choices: [{ finish_reason: 'stop',
      message: { content: JSON.stringify(generated) } }] });
  };
  const args = { config, store, clock, sttAdapter, clinicalTransport, logger: options.logger ?? logger, whatsappTransport: options.whatsappTransport,
    outboundTransport: options.outboundTransport };
  const app = createApp(args);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  config.allowedOrigins.add(origin);
  const hashed = await hashPassword(password);
  for (const [key, id] of Object.entries(actors)) {
    const role = key === 'administrator' ? key : key.toLowerCase().includes('doctor') ? 'doctor' : 'patient';
    store.accounts.create({ id, username: id, role, displayName: 'Synthetic ' + key, password: hashed,
      ...(role === 'doctor' ? { specialty: 'general' } : {}) });
  }

  const headers = { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' };
  async function request(path, cookie, body, expected = 200) {
    const result = await fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.equal(result.status, expected, path + ' expected ' + expected + ' but returned ' + result.status);
    if (result.headers.has('set-cookie')) return result.headers.get('set-cookie').split(';')[0];
    return result.status === 204 ? null : result.json();
  }

  const cookies = {};
  async function signIn(...roles) {
    await Promise.all(roles.map(async role => { cookies[role] = await request('/auth/login', null, { username: actors[role], password }); }));
  }
  try { await signIn(...Object.keys(actors)); } catch (error) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
    throw error;
  }
  store.appointments.addSlots(null, actors.doctor, [starts]);
  const slot = store.appointments.available(actors.doctor, starts, starts + 1)[0];
  const { appointment } = await request('/appointments', cookies.patient, { slotId: slot.id }, 201);
  const base = '/appointments/' + appointment.id;
  const state = (actor, path = '', data, expected) => request(base + '/scribe' + path, cookies[actor], data, expected);
  const rtc = (actor, path, data, expected) => request(base + '/consultation' + path, cookies[actor], data, expected);
  const doc = (actor, path = '', data, expected) => request(base + '/documentation' + path, cookies[actor], data, expected);
  const summary = (actor, expected) => request(base + '/summary', cookies[actor], undefined, expected);
  const grants = {};
  async function join(actor) {
    grants[actor] = await rtc(actor, '/join', {});
    await rtc(actor, '/events', { event: 'joined', grant: grants[actor].grant });
    return grants[actor];
  }
  const consent = (actor, decision, expected) => state(actor, '/consent', {
    decision, grant: grants[actor]?.grant, policy: config.scribe.policy,
  }, expected);
  async function activate() {
    await Promise.all([join('patient'), join('doctor')]);
    await Promise.all([consent('patient', 'accepted'), consent('doctor', 'accepted')]);
    return state('doctor');
  }
  const complete = () => rtc('doctor', '/events', { event: 'completed', grant: grants.doctor.grant });
  const relay = (uid, packets, expected, actor = 'doctor') =>
    state(actor, '/segments', { publisherUid: uid, grant: grants[actor]?.grant, packets }, expected);
  async function close() {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    store.close();
  }
  return { config, store, origin, app, actors, grants, counters, agents, cookies, appointment, base, join,
    consent, activate, complete, relay, doc, summary, state, rtc, request, signIn, clock, close,
    advance: ms => { now += ms; }, restart: () => createApp(args).locals.scribe };
}

module.exports = { makeFixture, packet, content, quoted, directions, password };
