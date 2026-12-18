'use strict';

const assert = require('node:assert/strict');
const { fixture, phone } = require('./phase6-fixture');

const relay = 'synthetic-pstn-gateway-relay-key-for-tests';
const caller = '+12025550124';
const standards = {
  CITYHEALTH_OUTBOUND_VOICE_ENABLED: 'true',
  CITYHEALTH_OUTBOUND_VOICE_DRY_RUN: 'false',
  CITYHEALTH_OUTBOUND_VOICE_LIVE_AUTHORIZED: 'true',
  CITYHEALTH_OUTBOUND_VOICE_CONTROL_SECRET: 'synthetic-voice-control-secret-for-tests',
  CITYHEALTH_OUTBOUND_VOICE_GATEWAY_RELAY_SECRET: relay,
  CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN: 'https://appointments.cityhealth-fixtures.com',
  CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL: 'https://relay.cityhealth-fixtures.com/voice-events',
  CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS: phone,
  CITYHEALTH_OUTBOUND_VOICE_COUNTRY_PREFIXES: '+1',
  CITYHEALTH_OUTBOUND_VOICE_TIME_ZONE: 'UTC',
  CITYHEALTH_OUTBOUND_VOICE_START_HOUR: '9',
  CITYHEALTH_OUTBOUND_VOICE_END_HOUR: '19',
  AGORA_PSTN_AUTHORIZATION: 'Basic ' + Buffer.from('synthetic-gateway').toString('base64'),
  AGORA_CUSTOMER_ID: 'synthetic-account',
  AGORA_CUSTOMER_SECRET: 'synthetic-agora-secret',
  MURF_API_KEY: 'synthetic-voice-key',
  MURF_VOICE_ID: 'en-IN-shweta',
  VOBIZ_SIP_HOST: 'sip-trunk.example',
  VOBIZ_SIP_USERNAME: 'synthetic-sip-user',
  VOBIZ_SIP_PASSWORD: 'synthetic-sip-credential',
  VOBIZ_SIP_CALLER_ID: caller,
};
const startTime = Date.UTC(2030, 3, 1, 16);
const bookingLeadTime = 2 * 3600000;

async function voiceFixture(t, opts = {}) {
  const calls = [];
  const agents = new Map();
  const sessions = new Map();
  let joined = 0;
  let dialed = 0;

  const f = await fixture(t, { ...opts, admin: true, starts: opts.starts || startTime, leadMs: opts.leadMs || bookingLeadTime,
    env: { ...standards, ...opts.env }, async outboundTransport(url, init) {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, method: init.method, body, auth: init.headers.Authorization });
      assert.equal(init.signal.aborted, false);
      if (url === 'https://sipcm.agora.io/v1/api/pstn') {
        if (body.action === 'endcall') {
          const override = opts.end?.(body.callid);
          if (override) return override;
          sessions.delete(body.callid);
          return Response.json({ success: true });
        }
        const id = 'synthetic-call-' + ++dialed;
        sessions.set(id, body.channel);
        if (opts.dial) return opts.dial(id, body, dialed);
        return Response.json({ success: true, callid: id });
      }
      const path = new URL(url).pathname;
      if (path.startsWith('/dev/v1/channel/user/property/')) return opts.participant(path, init);
      if (path.endsWith('/join')) {
        const id = 'synthetic-agent-' + ++joined;
        agents.set(id, { channel: body.properties.channel, id, status: 'RUNNING' });
        if (opts.join) return opts.join(id, body);
        return Response.json({ agent_id: id, status: 'STARTING' });
      }
      if (path.endsWith('/agents')) {
        const items = [...agents.values()].filter(item => item.channel === new URL(url).searchParams.get('channel') && item.status !== 'STOPPED');
        return Response.json({ data: { list: items.map(item => ({ agent_id: item.id })) }, meta: { total: items.length } });
      }
      if (path.endsWith('/leave')) {
        const id = path.split('/').at(-2);
        if (agents.has(id)) agents.get(id).status = 'STOPPED';
        return Response.json({});
      }
      const id = path.split('/').at(-1);
      return agents.has(id) ? Response.json({ status: agents.get(id).status }) : new Response(null, { status: 404 });
    },
  });
  const root = '/patients/me/voice-reminders';
  const admin = '/admin/voice-reminders';
  const voice = f.app.locals.outboundVoice;
  const preference = (body, expected, actor = 'patient') => f.request(root, f.cookies[actor], body, expected);
  const accept = (expected) => preference({ optedIn: true, version: f.config.outboundVoice.policy, language: 'en-IN' }, expected);
  const preview = (expected, actor = 'administrator', bookingId = f.appointment.id) =>
    f.request(admin + '/preview/' + bookingId, f.cookies[actor], undefined, expected);
  const confirm = (id, expected = 200, actor = 'patient') => f.request(root + '/' + id + '/verify', f.cookies[actor], {}, expected);
  const queue = async (id = f.appointment.id) => {
    const data = await preview(200, 'administrator', id);
    return f.request(admin, f.cookies.administrator, { bookingId: id, confirmation: data.confirmation, confirmed: true }, 202);
  };
  const item = id => f.store.db.get('SELECT * FROM outbound_voice_calls WHERE id=?', id);
  const attempt = id => f.store.db.get('SELECT * FROM outbound_voice_attempts WHERE call_id=? ORDER BY number DESC LIMIT 1', id);
  const ready = async () => { await f.verify(); await accept(); };
  async function launch() {
    await ready();
    const pending = await queue();
    await voice.tick();
    return pending.id;
  }
  const gateway = (id, state, props = {}, expected = 200, header = 'Bearer ' + relay, strict = false) => {
    const a = attempt(id);
    return post('/gateway', { event: state, appid: f.config.agora.appId, timestamp: Math.floor(f.clock() / 1000),
      direction: 'outbound', channel: a.channel, uid: String(a.pstn_uid), callid: a.provider_id || '',
      from: caller, to: opts.recipient || phone, ...props }, expected, header, strict);
  };
  function tool(id, action, props = {}, expected = 200, header = null) {
    const a = attempt(id);
    const start = calls.find(value => value.url.endsWith('/join') && value.body.properties.channel === a.channel);
    const tools = start.body.properties.llm.tools;
    const auth = tools.find(entry => entry.server.url.endsWith('/' + action)).server.headers.Authorization;
    return post('/' + action, { channel: a.channel, requestId: 'synthetic-tool', ...props }, expected, header || auth);
  }
  async function post(path, body, expected, auth, strict = false) {
    const response = await fetch(f.origin + '/webhooks/outbound-voice' + path, { method: 'POST',
      headers: { Authorization: auth, 'Content-Type': 'application/json', ...(strict && { 'X-CityHealth-Demo-Relay': '1' }) }, body: JSON.stringify(body) });
    assert.equal(response.status, expected);
    return path === '/gateway' ? null : response.json();
  }

  return { ...f, admin, calls, agents, sessions, voice, preference, accept, preview, confirm, queue, item, attempt,
    ready, launch, gateway, tool, restartVoice: () => f.app.locals.outboundVoice.tick({ restart: true }) };
}

module.exports = { voiceFixture, standards, caller };
