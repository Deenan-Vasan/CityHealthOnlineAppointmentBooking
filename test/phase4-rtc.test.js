'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createConsultationRtc } = require('../js/consultation-rtc');

function failure(status) { return Object.assign(new Error('Fixture request failed'), { status }); }

function fixture({ role = 'patient', rtcEnd = 900000 } = {}) {
  const metrics = [];
  const callbacks = new Map();
  const sdkCallbacks = new Map();
  const requests = [];
  const timers = new Map();
  const deviceEvents = new EventTarget();
  const captured = [];
  let now = 10000;
  let serverStatus = 'ready';
  let failRenew;
  let permissionError;
  let capture;
  let joinResponse;
  let id = 0;
  let devices = [
    { kind: 'audioinput', deviceId: 'mic1', label: 'Synthetic mic' },
    { kind: 'audioinput', deviceId: 'mic2', label: 'Synthetic headset' },
    { kind: 'videoinput', deviceId: 'cam1', label: 'Synthetic camera' },
    { kind: 'videoinput', deviceId: 'cam2', label: 'Synthetic second camera' },
  ];
  const local = {};
  const remote = {};
  function track(kind, initialDevice) {
    let deviceId = initialDevice;
    const events = new Map();
    return {
      on(name, fn) { events.set(name, fn); },
      off(name) { events.delete(name); metrics.push(kind + ':off'); },
      end() { events.get('track-ended')?.(); },
      stop() { metrics.push(kind + ':stop'); },
      close() { metrics.push(kind + ':close'); },
      play(target) { metrics.push([kind, 'play', target]); },
      async setMuted(value) { metrics.push([kind, 'muted', value]); },
      async setEnabled(value) { metrics.push([kind, 'enabled', value]); },
      async setDevice(value) { deviceId = value; metrics.push([kind, 'device', value]); },
      getMediaStreamTrack() { return { getSettings: () => ({ deviceId }) }; },
      getVolumeLevel() { return 0.65; },
    };
  }
  const client = {
    remoteUsers: [],
    connectionState: 'CONNECTED',
    on: (event, fn) => callbacks.set(event, fn),
    off: event => callbacks.delete(event),
    join: async (_appId, channel, _token, uid) => { metrics.push(['join', channel, uid]); },
    publish: async value => { metrics.push(['publish', Array.isArray(value) ? value.length : 1]); },
    unpublish: async () => { metrics.push('unpublish'); },
    subscribe: async (peer, kind) => { metrics.push(['subscribe', peer.uid, kind]); },
    renewToken: async token => { metrics.push(['renewToken', token]); },
    leave: async () => { metrics.push('leave'); },
  };
  const sdk = {
    createClient: () => client,
    on: (event, fn) => sdkCallbacks.set(event, fn),
    off: event => sdkCallbacks.delete(event),
    createMicrophoneAudioTrack: options => makeTrack('mic', options.microphoneId),
    createCameraVideoTrack: options => makeTrack('camera', options.cameraId),
  };
  async function makeTrack(kind, deviceId) {
    metrics.push([kind, 'capture', deviceId]);
    if (permissionError) throw permissionError;
    if (capture) await capture;
    const item = track(kind, deviceId || (kind === 'mic' ? 'mic1' : 'cam1'));
    captured.push(item);
    return item;
  }
  function grant(token) {
    // The server and browser clock origins differ. Only relative TTLs are usable.
    const offset = 1700000000000;
    const deadline = Math.min(now + 120000, rtcEnd);
    return {
      channel: 'assigned-room', uid: 11, peerUid: 22, grant: 'opaque-fixture', token,
      appId: 'fixture-app', serverTime: now + offset, rtcExpiresAt: deadline + offset,
      grantExpiresAt: deadline + offset, endsAt: rtcEnd + offset,
    };
  }
  const controller = createConsultationRtc({
    loadSdk: async () => sdk,
    request: async (action, body, options) => {
      requests.push({ action, body, options });
      if (action === 'join') return joinResponse || grant('initial-fixture');
      if (action === 'renew') {
        if (failRenew) throw failRenew;
        return grant('renewed-fixture');
      }
      if (action === 'summary') return { consultation: { status: serverStatus, canJoin: true } };
      if (body.event === 'completed') return { status: 'completed' };
      return { status: serverStatus };
    },
    role, localPlayer: local, remotePlayer: remote, clock: () => now, notify() {},
    mediaDevices: Object.assign(deviceEvents, { getUserMedia() {}, enumerateDevices: async () => devices }),
    setTimer: (fn, delay) => {
      const timer = ++id;
      timers.set(timer, { fn, at: now + delay });
      return timer;
    },
    clearTimer: timer => timers.delete(timer),
  });
  return {
    controller, client, callbacks, sdkCallbacks, requests, metrics, captured, local, remote, track, grant,
    denied: value => { permissionError = value; },
    reserve: value => { joinResponse = value; },
    holdCapture: value => { capture = value; },
    renewError: value => { failRenew = value; },
    status: value => { serverStatus = value; },
    devices: value => { devices = value; deviceEvents.dispatchEvent(new Event('devicechange')); },
    advance: async value => {
      now += value;
      for (const [key, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now || !timers.delete(key)) continue;
        await timer.fn();
      }
    },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
const count = (fixture, action) => fixture.requests.filter(item => item.action === action).length;

test('preflight waits for separate device gestures, then joins audio-only with the preview microphone', async t => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await flush();
  assert.equal(f.controller.state().phase, 'preview');
  assert.equal(f.metrics.length, 0);
  assert.equal(f.requests.length, 0);
  await f.controller.selectDevice('audio', 'mic2');
  await f.controller.toggle('audio');
  assert.equal(f.controller.level(), 0.65);
  assert.deepEqual(f.metrics, [['mic', 'capture', 'mic2']]);
  assert.equal(f.requests.length, 0);
  await Promise.all([f.controller.join(), f.controller.join()]);
  assert.equal(count(f, 'join'), 1);
  assert.deepEqual(f.metrics.slice(1), [['join', 'assigned-room', 11], ['publish', 1]]);
  assert.equal(f.controller.state().inputs.video.active, false);
  assert.equal(f.controller.state().peerPresent, false);
});

test('permission denied, absent camera and device-in-use leave preferences off without locking out the room', async t => {
  const f = fixture();
  t.after(() => f.controller.stop());
  f.denied({ code: 'PERMISSION_DENIED' });
  await f.controller.toggle('audio');
  assert.match(f.controller.state().inputs.audio.error, /browser settings/);
  f.denied({ name: 'NotFoundError' });
  await f.controller.toggle('video');
  assert.match(f.controller.state().inputs.video.error, /No usable camera/);
  f.denied({ name: 'NotReadableError' });
  await f.controller.toggle('video');
  assert.match(f.controller.state().inputs.video.error, /in use/);
  assert.equal(f.requests.length, 0);
  await f.controller.join();
  assert.equal(f.controller.state().phase, 'active');
  assert.ok(!f.metrics.some(item => Array.isArray(item) && item[0] === 'publish'));
});

test('SDK microphone mute, camera enable, and device switches keep publication and UI synchronized', async t => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await f.controller.toggle('video');
  assert.ok(f.metrics.some(item => Array.isArray(item) && item[0] === 'camera' && item[1] === 'play' && item[2] === f.local));
  await f.controller.selectDevice('video', 'cam2');
  await f.controller.join();
  await f.controller.toggle('audio');
  await f.controller.toggle('audio');
  assert.equal(f.controller.state().inputs.audio.active, false);
  await f.controller.toggle('audio');
  await f.controller.selectDevice('audio', 'mic2');
  await f.controller.toggle('video');
  assert.equal(f.controller.state().inputs.video.active, false);
  await f.controller.toggle('video');
  assert.equal(f.controller.state().inputs.video.active, true);
  assert.deepEqual(f.metrics.filter(item => Array.isArray(item) && ['device', 'muted', 'enabled'].includes(item[1])), [
    ['camera', 'device', 'cam2'], ['mic', 'muted', true], ['mic', 'muted', false],
    ['mic', 'device', 'mic2'], ['camera', 'enabled', false], ['camera', 'enabled', true],
  ]);
  assert.equal(f.metrics.filter(item => Array.isArray(item) && item[0] === 'publish').length, 2);
});

test('track-ended and device removal clear actual controls and do not auto-capture replacements', async t => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await flush();
  await f.controller.toggle('audio');
  await f.controller.toggle('video');
  f.captured[0].end();
  assert.equal(f.controller.state().inputs.audio.active, false);
  assert.match(f.controller.state().inputs.audio.error, /permission changed/);
  f.devices([{ kind: 'videoinput', deviceId: 'cam2', label: 'Synthetic replacement' }]);
  await flush();
  assert.equal(f.controller.state().inputs.video.active, false);
  assert.equal(f.captured.length, 2);
  assert.ok(f.metrics.includes('mic:close') && f.metrics.includes('camera:close'));
});

test('peer presence and independent publications survive reconnection without a second client join', async t => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await f.controller.join();
  const peer = { uid: 22, audioTrack: f.track('remote-audio'), videoTrack: f.track('remote-video') };
  f.callbacks.get('user-joined')({ uid: 123 });
  assert.equal(f.controller.state().peerPresent, false);
  f.callbacks.get('user-joined')(peer);
  assert.equal(f.controller.state().peerPresent, true);
  assert.equal(f.controller.state().remoteVideo, false);
  await Promise.all([f.callbacks.get('user-published')(peer, 'video'), f.callbacks.get('user-published')(peer, 'video')]);
  await f.callbacks.get('user-published')(peer, 'audio');
  await f.callbacks.get('user-published')({ uid: 999 }, 'audio');
  assert.deepEqual(f.metrics.filter(item => Array.isArray(item) && item[0] === 'subscribe'), [
    ['subscribe', 22, 'video'], ['subscribe', 22, 'audio'],
  ]);
  assert.equal(f.controller.state().remoteAudio, true);
  f.sdkCallbacks.get('autoplay-failed')();
  assert.equal(f.controller.state().audioBlocked, true);
  f.controller.enableRemoteAudio();
  assert.equal(f.controller.state().audioBlocked, false);
  f.callbacks.get('user-unpublished')(peer, 'video');
  assert.equal(f.controller.state().remoteVideo, false);
  assert.equal(f.controller.state().remoteAudio, true);
  f.callbacks.get('connection-state-change')('RECONNECTING');
  f.callbacks.get('media-reconnect-start')(22);
  f.callbacks.get('network-quality')({ uplinkNetworkQuality: 4 });
  assert.equal(f.controller.state().recoveringMedia, true);
  assert.equal(f.controller.state().poorNetwork, true);
  f.callbacks.get('connection-state-change')('CONNECTED');
  f.callbacks.get('media-reconnect-end')(22);
  assert.equal(f.controller.state().recoveringMedia, false);
  f.callbacks.get('user-left')(peer);
  assert.equal(f.controller.state().peerPresent, false);
  assert.equal(f.controller.state().remoteAudio, false);
  assert.equal(count(f, 'join'), 1);
});

test('lease timer renews in place, coalesces renewal requests, and does not republish tracks', async t => {
  const f = fixture();
  t.after(() => f.controller.stop());
  await f.controller.toggle('audio');
  await f.controller.join();
  await f.advance(85000);
  assert.equal(count(f, 'renew'), 1);
  assert.deepEqual(f.metrics.at(-1), ['renewToken', 'renewed-fixture']);
  await f.callbacks.get('token-privilege-will-expire')();
  assert.equal(count(f, 'renew'), 1);
  await Promise.all([f.controller.renew(), f.controller.renew(), f.controller.renew()]);
  assert.equal(count(f, 'renew'), 2);
  assert.equal(f.metrics.filter(item => Array.isArray(item) && item[0] === 'publish').length, 1);
});

test('transient renewal failures retry, but a revoked grant stops devices and future renewal', async () => {
  const f = fixture();
  await f.controller.toggle('audio');
  await f.controller.join();
  f.renewError(failure(503));
  await f.advance(85000);
  assert.equal(f.controller.state().phase, 'active');
  assert.match(f.controller.state().message, /Retrying/);
  f.renewError(failure(403));
  await f.advance(4000);
  assert.equal(f.controller.state().phase, 'ended');
  assert.match(f.controller.state().message, /no longer valid/);
  assert.ok(f.metrics.includes('mic:close'));
  assert.equal(f.callbacks.size, 0);
  await f.advance(200000);
  assert.equal(count(f, 'renew'), 2);
  assert.equal(count(f, 'events'), 2);
});

test('a lease capped by room end expires locally without repeatedly requesting grants', async () => {
  const f = fixture({ rtcEnd: 50000 });
  await f.controller.join();
  await f.advance(12000);
  await f.callbacks.get('token-privilege-will-expire')();
  assert.equal(count(f, 'renew'), 0);
  await f.advance(28000);
  assert.equal(f.controller.state().phase, 'ended');
  assert.equal(count(f, 'join'), 1);
  assert.ok(f.metrics.includes('leave'));
});

test('cancel releases late permission tracks and late grants without joining or publishing', async () => {
  const f = fixture();
  const pendingCapture = deferred();
  f.holdCapture(pendingCapture.promise);
  const requesting = f.controller.toggle('video');
  await flush();
  await f.controller.stop();
  pendingCapture.resolve();
  await requesting;
  assert.ok(f.metrics.includes('camera:close'));
  assert.equal(count(f, 'join'), 0);

  const late = fixture();
  const pendingJoin = deferred();
  late.reserve(pendingJoin.promise);
  const joining = late.controller.join();
  await flush();
  await late.controller.stop();
  pendingJoin.resolve(late.grant('late-token-fixture'));
  await joining;
  assert.equal(late.requests.at(-1).body.event, 'left');
  assert.equal(late.requests.at(-1).options.keepalive, true);
  assert.equal(late.metrics.length, 0);
});

test('completion checks the attending doctor and waits for the server result before closing', async t => {
  const patient = fixture();
  t.after(() => patient.controller.stop());
  await patient.controller.join();
  assert.equal(await patient.controller.confirmable(), false);
  await patient.controller.complete();
  assert.ok(!patient.requests.some(call => call.body?.event === 'completed'));

  const doctor = fixture({ role: 'doctor' });
  await doctor.controller.join();
  assert.equal(doctor.controller.state().canComplete, false);
  doctor.callbacks.get('user-joined')({ uid: 22 });
  assert.equal(await doctor.controller.confirmable(), false);
  doctor.callbacks.get('user-left')({ uid: 22 });
  doctor.status('in_progress');
  assert.equal(doctor.controller.state().peerPresent, false);
  assert.equal(await doctor.controller.confirmable(), true);
  assert.equal(doctor.controller.state().completed, false);
  await Promise.all([doctor.controller.complete(), doctor.controller.complete()]);
  assert.equal(doctor.controller.state().completed, true);
  assert.equal(doctor.requests.filter(call => call.body?.event === 'completed').length, 1);
  assert.ok(!doctor.requests.some(call => call.body?.event === 'left'));
});
