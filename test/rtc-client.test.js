'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { test } = require('node:test');

test('browser RTC joins the server room, renews its scoped token, accepts only agent signals, and cleans up', async () => {
  const events = new Map();
  const actions = [];
  const requests = [];
  const sdk = [];
  const logs = [];
  let failStart = false;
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
  const AgoraRTC = { VERSION: '4.24.3', setLogLevel: level => sdk.push(level),
    disableLogUpload: () => sdk.push('uploads disabled'),
    createClient: () => { sdk.push('client'); return rtc; }, createMicrophoneAudioTrack: async () => track };
  const sandbox = {
    AgoraRTC, window: {}, document: { querySelector: () => null, querySelectorAll: () => [] },
    TextDecoder, setTimeout, clearTimeout, AbortController,
    console: { info: (...parts) => logs.push(parts), error: (...parts) => logs.push(parts) },
    fetch: async (path, options) => {
      if (path === '/api/config') return { ok: true, json: async () => ({ rtcLogLevel: 0 }) };
      const body = JSON.parse(options.body);
      requests.push([path, body]);
      assert.equal(options.headers['X-CityHealth-Request'], '1');
      if (failStart && path === '/api/agent/start') return { ok: false, status: 502 };
      const result = path === '/api/token' ? (body.roomId ? { token: 'renewed-fixture-token' } : grant) :
        path === '/api/agent/start' ? { agent_id: 'agent-fixture' } : {};
      return { ok: true, json: async () => result };
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve('../js/config.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(require.resolve('../js/agora.js'), 'utf8'), context);
  const CityHealthAgora = vm.runInContext('CityHealthAgora', context);
  const client = new CityHealthAgora({ SERVER_URL: '', AUDIO: { SAMPLE_RATE: 16000 } });
  const signals = [];
  client.on('ui-signal', signal => signals.push(signal.action));
  assert.equal(await client.start('booking'), true);
  assert.deepEqual(sdk, [0, 'uploads disabled', 'client']);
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

  actions.length = 0;
  requests.length = 0;
  failStart = true;
  let started = 0;
  let startupError;
  client.on('connected', () => started++);
  client.on('error', ({ message }) => { startupError = message; });
  assert.equal(await client.start('booking'), false);
  assert.equal(started, 0);
  assert.match(startupError, /Live voice could not start/);
  assert.deepEqual(requests.at(-1), ['/api/agent/stop', { roomId: grant.roomId }]);
  assert.deepEqual(actions.slice(2), [['stop track'], ['close track'], ['leave']]);
  assert.deepEqual(sdk, [0, 'uploads disabled', 'client', 'client']);
  const diagnostics = JSON.stringify(logs);
  assert.match(diagnostics, /HealthBook AI.*channel joined/);
  assert.doesNotMatch(diagnostics, /browser-fixture-token|renewed-fixture-token|channel-fixture|room-fixture/);
});

test('RTC audio keeps one SDK source during delayed publication, avatar fallback, autoplay and reconnect', async t => {
  const playing = new Set();
  const starts = [];
  const clients = [];
  const globalEvents = new Map();
  const requests = [];
  let button;
  let resumeCount = 0;
  let subscribeLater;
  const track = name => ({
    play() {
      assert.equal(playing.size, 0, 'stop the old playback before starting a track');
      playing.add(name);
      starts.push(name);
    },
    stop: () => playing.delete(name),
    getVolumeLevel: () => 0,
  });
  const AgoraRTC = {
    on: (event, fn) => globalEvents.set(event, fn),
    off: (event, fn) => { if (globalEvents.get(event) === fn) globalEvents.delete(event); },
    resumeAudioContext: () => { resumeCount++; },
    createClient() {
      const events = new Map();
      const rtc = {
        events,
        on: (event, fn) => events.set(event, fn),
        removeAllListeners: () => events.clear(),
        join: async () => {},
        leave: async () => { assert.equal(playing.size, 0); },
        publish: async () => {},
        subscribe: user => user.wait,
      };
      clients.push(rtc);
      return rtc;
    },
    createMicrophoneAudioTrack: async config => {
      assert.equal(config.AEC, true);
      return { stop() {}, close() {} };
    },
  };
  const sandbox = {
    AgoraRTC, window: {}, console: { info() {} },
    document: {
      querySelectorAll: () => [],
      createElement(tag) {
        assert.equal(tag, 'button', 'audio playback must be owned by the SDK');
        return { style: {}, remove() { if (button === this) button = null; } };
      },
      body: { appendChild(node) { button = node; } },
    },
    setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
    fetch: async (path, options) => {
      const body = JSON.parse(options.body);
      requests.push([path, body]);
      return { ok: true, json: async () => path === '/api/token'
        ? { roomId: 'room-' + clients.length, channel: 'channel-' + clients.length, agentUid: 12, avatarUid: 13 }
        : { agent_id: 'agent' } };
    },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve('../js/agora.js'), 'utf8'), context);
  const CityHealthAgora = vm.runInContext('CityHealthAgora', context);
  const voice = new CityHealthAgora({ SERVER_URL: '', AUDIO: { CHECK_INTERVAL_MS: 100 } });
  t.after(() => voice.stop());

  assert.equal(await voice.start('booking'), true);
  const events = clients[0].events;
  const publish = events.get('user-published');
  const unpublish = events.get('user-unpublished');
  const agent = { uid: 12, audioTrack: track('agent'), wait: new Promise(resolve => { subscribeLater = resolve; }) };
  const avatar = { uid: 13, audioTrack: track('avatar') };
  const agentSubscribed = publish(agent, 'audio');
  await publish(avatar, 'audio');
  subscribeLater();
  await agentSubscribed;
  assert.deepEqual(starts, ['avatar']);
  await publish({ uid: 99, audioTrack: track('unrelated') }, 'audio');
  assert.deepEqual([...playing], ['avatar']);

  globalEvents.get('autoplay-failed')();
  const unlock = button.onclick;
  unpublish(avatar, 'audio');
  assert.deepEqual([...playing], ['agent']);
  unlock();
  assert.equal(resumeCount, 1);
  assert.deepEqual(starts, ['avatar', 'agent', 'agent']);

  const stale = { uid: 13, audioTrack: track('stale avatar'), wait: new Promise(resolve => { subscribeLater = resolve; }) };
  const staleSubscribed = publish(stale, 'audio');
  unpublish(stale, 'audio');
  await publish(avatar, 'audio');
  subscribeLater();
  await staleSubscribed;
  const connection = events.get('connection-state-change');
  connection('RECONNECTING', 'CONNECTED');
  assert.equal(playing.size, 0);
  connection('CONNECTED', 'RECONNECTING');
  assert.deepEqual([...playing], ['avatar']);
  assert.ok(!starts.includes('stale avatar'));

  for (let run = 0; run < 3; run++) {
    const client = clients.at(-1);
    await voice.stop();
    assert.equal(client.events.size, 0);
    assert.equal(globalEvents.size, 0);
    assert.equal(playing.size, 0);
    if (run < 2) assert.deepEqual(await Promise.all([voice.start('booking'), voice.start('booking')]), [true, true]);
  }
  await publish(avatar, 'audio');
  assert.equal(playing.size, 0, 'callbacks from old clients cannot play after cleanup');
  assert.equal(clients.length, 3);
  for (const path of ['/api/agent/start', '/api/agent/stop']) {
    assert.deepEqual(requests.filter(request => request[0] === path).map(request => request[1].roomId),
      ['room-0', 'room-1', 'room-2']);
  }
});
