'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

test('browser RTC joins the server room, renews its scoped token, accepts only agent signals, and cleans up', async () => {
  const events = new Map();
  const actions = [];
  const requests = [];
  const grant = {
    roomId: 'room-fixture', appId: 'app-fixture', channel: 'channel-fixture',
    uid: 11, agentUid: 12, avatarUid: 13, token: 'browser-fixture-token',
  };
  const rtc = {
    on: (event, handler) => events.set(event, handler),
    join: async (...args) => { actions.push(['join', ...args]); },
    publish: async () => { actions.push(['publish']); },
    renewToken: async token => { actions.push(['renew', token]); },
    leave: async () => { actions.push(['leave']); },
  };
  const track = { stop: () => actions.push(['stop track']), close: () => actions.push(['close track']) };
  const AgoraRTC = { createClient: () => rtc, createMicrophoneAudioTrack: async () => track };
  const sandbox = {
    AgoraRTC, window: {}, document: { querySelector: () => null, querySelectorAll: () => [] },
    TextDecoder, setTimeout, clearTimeout, AbortController,
    fetch: async (path, options) => {
      const body = JSON.parse(options.body);
      requests.push([path, body]);
      assert.equal(options.headers['X-CityHealth-Request'], '1');
      const result = path === '/api/token' ? (body.roomId ? { token: 'renewed-fixture-token' } : grant) : {};
      return { ok: true, json: async () => result };
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve('../js/agora.js'), 'utf8'), context);
  const CityHealthAgora = vm.runInContext('CityHealthAgora', context);
  const client = new CityHealthAgora({ SERVER_URL: '', AUDIO: { SAMPLE_RATE: 16000 } });
  const signals = [];
  client.on('ui-signal', signal => signals.push(signal.action));
  assert.equal(await client.start('booking'), true);
  assert.deepEqual(actions[0], ['join', grant.appId, grant.channel, grant.token, grant.uid]);
  assert.deepEqual(requests[0], ['/api/token', { flow: 'booking' }]);
  assert.equal(requests[1][0], '/api/agent/start');
  assert.equal(requests[1][1].roomId, grant.roomId);

  const message = new TextEncoder().encode(JSON.stringify({
    object: 'message.user', content: { type: 'ui_signal', action: 'symptoms_collected' },
  }));
  events.get('stream-message')(99, message);
  events.get('stream-message')(String(grant.agentUid), message);
  assert.deepEqual(signals, ['symptoms_collected']);
  await events.get('token-privilege-will-expire')();
  assert.deepEqual(requests[2], ['/api/token', { roomId: grant.roomId }]);
  assert.deepEqual(actions[2], ['renew', 'renewed-fixture-token']);

  await client.stop();
  assert.deepEqual(requests[3], ['/api/agent/stop', { roomId: grant.roomId }]);
  assert.deepEqual(actions.slice(3), [['stop track'], ['close track'], ['leave']]);
  assert.equal(client.isConnected, false);
});
