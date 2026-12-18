'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { createVoiceProxy } = require('../scripts/pstn-demo-proxy');
const { mapAstroVani } = require('../scripts/configure-demo-pstn');
const { createOutboundAgora } = require('../backend/services/outbound-agora');

const appId = 'a'.repeat(32);
const channel = 'cityhealth-reminder-' + 'c'.repeat(32);

test('CityHealth preserves the AstroVani direct gateway request fields and scopes orphan lookup', async () => {
  const source = { AGORA_APP_ID: appId, AGORA_PSTN_AUTH: 'Basic dGVzdA==',
    AGORA_PSTN_SIP: 'trunk.sip.vobiz.ai:5060;transport=udp;username=fixture;password=fixture-secret;srtp=true',
    VOBIZ_FROM_NUMBER: '+12025550124' };
  assert.throws(() => mapAstroVani(source, 'b'.repeat(32)), /App ID/);
  const env = mapAstroVani(source, appId);
  const alternate = { ...source, AGORA_PSTN_SIP: 'trunk.sip.vobiz.ai:5070;transport=tcp;username=fixture;password=fixture-secret;srtp=false' };
  const alternateEnv = mapAstroVani(alternate, appId);
  assert.equal(alternateEnv.VOBIZ_SIP_PORT, '5070');
  assert.equal(alternateEnv.VOBIZ_SIP_TRANSPORT, 'tcp');
  assert.equal(alternateEnv.VOBIZ_SIP_SRTP, 'false');
  assert.throws(() => mapAstroVani({ ...source, AGORA_PSTN_SIP: source.AGORA_PSTN_SIP + ';srtp=false' }, appId), /duplicate/);
  const calls = [];
  const rtc = { sign: (room, role) => {
    assert.equal(room.channel, channel);
    assert.equal(room.participantUid, 42);
    assert.equal(role, 'patient');
    return 'fixture-rtc-token';
  } };
  const provider = createOutboundAgora({ agora: { appId, base: 'https://api.agora.io' }, rtc, config: {
    authId: 'fixture', authSecret: 'fixture-engine-secret', endpoint: 'https://sipcm.agora.io/v1/api/pstn',
    authorization: env.AGORA_PSTN_AUTHORIZATION, relay: 'https://relay.example.test/pstn/fixture',
    sip: { host: env.VOBIZ_SIP_HOST, port: Number(env.VOBIZ_SIP_PORT), transport: env.VOBIZ_SIP_TRANSPORT,
      username: env.VOBIZ_SIP_USERNAME, password: env.VOBIZ_SIP_PASSWORD, callerId: env.VOBIZ_SIP_CALLER_ID,
      region: 'AREA_CODE_AS', srtp: env.VOBIZ_SIP_SRTP },
  }, transport: async (url, init) => {
    calls.push([url, init]);
    if (init.method === 'GET') return Response.json({ data: { list: [
      { agent_id: 'cityhealth-agent', channel }, { agent_id: 'astro-agent', channel: 'astro-session' },
    ] }, meta: { total: 2 } });
    return Response.json({ success: true, callid: 'fixture-call' });
  } });
  await provider.dial({ channel, pstn_uid: 42, agent_uid: 43 }, '+12025550255', Date.now() + 60000);
  assert.equal(calls[0][0], 'https://sipcm.agora.io/v1/api/pstn');
  assert.equal(calls[0][1].headers.Authorization, source.AGORA_PSTN_AUTH);
  assert.deepEqual(JSON.parse(calls[0][1].body), { appid: appId, action: 'outbound', token: 'fixture-rtc-token',
    channel, uid: '42', from: source.VOBIZ_FROM_NUMBER, to: '+12025550255', sip: source.AGORA_PSTN_SIP,
    region: 'AREA_CODE_AS', prompt: 'false', audio_scenario: '10', timeout: '120', webhook_url: 'https://relay.example.test/pstn/fixture' });
  await assert.rejects(provider.findAgents('astro-session'));
  assert.deepEqual(await provider.findAgents(channel), ['cityhealth-agent']);
  assert.equal(new URL(calls[1][0]).searchParams.get('channel'), channel);
});

test('gateway and Engine routes are isolated and forward only their own credentials', async t => {
  const secret = 'd'.repeat(64);
  const relay = 'e'.repeat(64);
  const engine = 'f'.repeat(64);
  const upstream = [];
  const transport = async (url, init) => {
    upstream.push({ url, ...init });
    return Response.json({ verified: true });
  };
  async function listen(mode) {
    const app = createVoiceProxy({ mode, upstreamPort: 3002, gatewaySecret: secret, relaySecret: relay, transport });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return 'http://127.0.0.1:' + server.address().port;
  }
  const [gateway, tools] = await Promise.all([listen('gateway'), listen('tools')]);
  const event = { event: 'agora_bridge_start', appid: appId, timestamp: 100, direction: 'outbound',
    channel, uid: '42', callid: 'fixture-call', from: '+12025550124', to: '+12025550255' };
  const send = (origin, route, body, auth = 'Bearer ' + engine) => fetch(origin + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: auth, Cookie: 'untrusted', 'X-CityHealth-Demo-Relay': '0' },
    body: JSON.stringify(body) });
  assert.equal((await send(gateway, '/pstn/' + 'a'.repeat(64), event)).status, 404);
  assert.equal((await send(gateway, '/pstn/', event)).status, 404);
  assert.equal((await send(gateway, '/pstn/' + secret, { ...event, rebridge: true })).status, 400);
  assert.equal((await send(gateway, '/pstn/' + secret, { ...event, channel: 'astro-session' })).status, 400);
  assert.equal((await send(gateway, '/pstn/' + secret + '?key=1', event)).status, 404);
  assert.equal((await send(gateway, '/dashboard', event)).status, 404);
  assert.equal((await send(tools, '/pstn/' + secret, event)).status, 404);
  assert.equal((await send(gateway, '/webhooks/outbound-voice/details', {})).status, 404);
  assert.equal(upstream.length, 0);
  assert.equal((await send(gateway, '/pstn/' + secret, event)).status, 200);
  assert.equal(upstream[0].url, 'http://127.0.0.1:3002/webhooks/outbound-voice/gateway');
  assert.deepEqual(upstream[0].headers, { 'Content-Type': 'application/json', Authorization: 'Bearer ' + relay,
    'X-CityHealth-Demo-Relay': '1' });
  const response = await send(tools, '/webhooks/outbound-voice/details', {});
  assert.deepEqual(await response.json(), { verified: true });
  assert.deepEqual(upstream[1].headers, { 'Content-Type': 'application/json', Authorization: 'Bearer ' + engine });
});
