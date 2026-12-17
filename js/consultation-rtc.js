'use strict';

// An instance owns exactly one preflight and one RTC connection. Retry uses a new instance
// after cleanup; the server retains the same appointment, channel, and participant UID.
function createConsultationRtc({ loadSdk, request, mediaDevices, localPlayer, remotePlayer, notify, role, onCaption, onActive,
  log = () => {}, reportNetwork = () => {},
  clock = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout }) {
  const kinds = ['audio', 'video'];
  const inputs = { audio: 'audioinput', video: 'videoinput' };
  const media = Object.fromEntries(kinds.map(kind => [kind, { deviceId: '', active: false, busy: false, error: '' }]));
  const streams = new Map();
  const reconnecting = new Set();
  const unbind = [];
  let devices = [];
  let deviceScan = 0;
  let phase = 'preview';
  let connection = 'DISCONNECTED';
  let peerPresent = false;
  let peerSeen = false;
  let serverStatus;
  let attended = false;
  let startedAt = null;
  let poorNetwork = false;
  let audioBlocked = false;
  let sdk;
  let client;
  let access;
  let renewal;
  let renewTimer;
  let expiryTimer;
  let validUntil;
  let roomUntil;
  let message = '';
  let completing = false;
  let completed = false;
  let stopped = false;
  let releasing = Promise.resolve();

  function state() {
    const inputState = Object.fromEntries(kinds.map(kind => {
      const { active, busy, deviceId, error, track } = media[kind];
      return [kind, { active, busy, deviceId, error, hasTrack: Boolean(track) }];
    }));
    return {
      phase, connection, inputs: inputState, devices, peerPresent, poorNetwork, audioBlocked, startedAt,
      remoteVideo: Boolean(streams.get('video')?.track), remoteAudio: Boolean(streams.get('audio')?.track),
      recoveringMedia: reconnecting.size > 0, completing, completed, message,
      canComplete: role === 'doctor' && phase === 'active' && connection === 'CONNECTED' && attended &&
        (peerSeen || serverStatus === 'in_progress'),
      canJoin: phase === 'preview' && !kinds.some(kind => media[kind].busy),
      canCapture: Boolean(mediaDevices?.getUserMedia),
    };
  }

  function emit() { notify(state()); }

  async function scanDevices() {
    if (!mediaDevices?.enumerateDevices || stopped) return;
    const scan = ++deviceScan;
    try {
      const found = (await mediaDevices.enumerateDevices()).filter(device => kinds.some(kind => inputs[kind] === device.kind));
      if (stopped || scan !== deviceScan) return;
      const previous = devices;
      devices = found;
      for (const kind of kinds) {
        const input = media[kind];
        const activeId = input.track?.getMediaStreamTrack?.()?.getSettings?.().deviceId;
        const visible = found.filter(device => device.kind === inputs[kind]);
        // Only infer removal when a previously enumerated concrete device has disappeared.
        if (!input.busy && activeId && previous.some(device => device.kind === inputs[kind] && device.deviceId === activeId) &&
            !visible.some(device => device.deviceId === activeId)) {
          lostDevice(kind, input.track);
        }
        if (input.deviceId && !visible.some(device => device.deviceId === input.deviceId)) {
          input.deviceId = '';
          input.pendingDevice = '';
        }
      }
      emit();
    } catch {
      // Enumeration can be restricted before permission. Default device selection still works.
    }
  }

  function deviceError(error, kind) {
    const label = kind === 'audio' ? 'microphone' : 'camera';
    const code = String(error?.code || error?.name || '');
    if (/NOT_ALLOWED|NotAllowed|PERMISSION_DENIED|SecurityError/i.test(code)) {
      return 'Allow ' + label + ' access in your browser settings, then try again.';
    }
    if (/NOT_SUPPORTED|NotSupported/i.test(code)) {
      return 'This browser does not support the selected ' + label + '. Continue without it or use a supported browser.';
    }
    if (/NOT_FOUND|NotFound|DEVICES_NOT|Overconstrained|CONSTRAINT/i.test(code)) {
      return 'No usable ' + label + ' was found. Connect a device or continue without it.';
    }
    if (/NOT_READABLE|NotReadable|IN_USE|AbortError|DEVICE_ERROR/i.test(code)) {
      return 'The ' + label + ' may be in use. Close other apps using it and try again.';
    }
    return 'The ' + label + ' could not be started or changed. Check the selected device and try again.';
  }

  function stopTrack(track, ended) {
    if (!track) return;
    if (ended) track.off?.('track-ended', ended);
    try { track.stop(); } catch {}
    try { track.close(); } catch {}
  }

  function dropInput(kind) {
    const input = media[kind];
    const { track, ended, published } = input;
    input.track = input.ended = null;
    input.pendingDevice = '';
    input.active = input.published = false;
    if (published && client && !stopped) Promise.resolve().then(() => {
      if (!stopped) return Promise.resolve(client.unpublish(track)).then(() => log('local media unpublished', { media: kind }));
    }).catch(() => log('local unpublish failed', { media: kind }, true));
    stopTrack(track, ended);
    if (track) log('local track closed', { media: kind });
  }

  function lostDevice(kind, track) {
    if (stopped || !track || media[kind].track !== track) return;
    dropInput(kind);
    media[kind].error = (kind === 'audio' ? 'Microphone' : 'Camera') +
      ' disconnected or permission changed. Choose another device or continue without it.';
    emit();
    scanDevices();
  }

  function usable() { return phase === 'preview' || (phase === 'active' && connection === 'CONNECTED'); }

  async function getSdk() {
    sdk ||= await loadSdk();
    if (!sdk) throw new Error('Agora SDK unavailable');
    return sdk;
  }

  async function changeInput(kind, operation) {
    const input = media[kind];
    if (stopped || input.busy || !usable()) return;
    input.busy = true;
    input.error = '';
    emit();
    try { await operation(input); }
    catch (error) {
      if (!stopped) {
        log('local media operation failed', { media: kind }, true);
        input.error = deviceError(error, kind);
      }
    }
    finally {
      input.busy = false;
      if (!stopped) { emit(); scanDevices(); }
    }
  }

  async function toggle(kind) {
    return changeInput(kind, async input => {
      const enable = !input.active;
      if (!enable && phase === 'preview') {
        dropInput(kind);
        return;
      }
      if (input.track) {
        const track = input.track;
        if (enable && input.pendingDevice) {
          await track.setDevice(input.pendingDevice);
          if (stopped || input.track !== track) return;
          input.pendingDevice = '';
        }
        if (kind === 'audio') await track.setMuted(!enable);
        else await track.setEnabled(enable);
        if (stopped || input.track !== track) return;
        input.active = enable;
        log('local media toggled', { media: kind, enabled: enable });
        if (kind === 'video') {
          if (enable) playLocal(track);
          else track.stop();
        }
        return;
      }
      if (!mediaDevices?.getUserMedia) {
        input.error = 'Device access requires HTTPS or localhost and a browser with media support.';
        return;
      }
      const agora = await getSdk();
      if (stopped) return;
      const options = input.deviceId ? { [kind === 'audio' ? 'microphoneId' : 'cameraId']: input.deviceId } : {};
      const track = kind === 'audio' ? await agora.createMicrophoneAudioTrack(options) :
        await agora.createCameraVideoTrack({ ...options, encoderConfig: '480p_1' });
      if (stopped) { stopTrack(track); return; }
      input.track = track;
      log('local track created', { media: kind });
      input.ended = () => lostDevice(kind, track);
      track.on?.('track-ended', input.ended);
      try {
        if (phase === 'active') {
          await client.publish(track);
          if (stopped || input.track !== track) return;
          input.published = true;
          log('local media published', { media: kind });
        }
        input.active = true;
        if (kind === 'video') playLocal(track);
      } catch (error) {
        if (input.track === track) dropInput(kind);
        throw error;
      }
    });
  }

  function playLocal(track) {
    try { track.play(localPlayer, { fit: 'cover', mirror: true }); }
    catch { media.video.error = 'The camera is on, but the local preview could not play.'; }
  }

  async function selectDevice(kind, deviceId) {
    return changeInput(kind, async input => {
      if (deviceId && !devices.some(device => device.kind === inputs[kind] && device.deviceId === deviceId)) {
        input.error = 'That device is no longer available. Select another device.';
        return;
      }
      const track = input.track;
      if (track) {
        const selected = deviceId || devices.find(device => device.kind === inputs[kind] && device.deviceId)?.deviceId;
        if (!selected) { input.error = 'Choose an available device or turn it off and on again.'; return; }
        if (!input.active) input.pendingDevice = selected;
        else await track.setDevice(selected);
        if (stopped || input.track !== track) return;
      }
      input.deviceId = deviceId;
    });
  }

  function level() {
    if (phase !== 'preview' || !media.audio.active) return 0;
    return media.audio.track?.getVolumeLevel?.() || 0;
  }

  function listen(target, event, handler) {
    if (!target?.on) return;
    target.on(event, handler);
    unbind.push(() => target.off?.(event, handler));
  }

  function isPeer(peer) { return !stopped && access && Number(peer.uid) === access.peerUid; }

  function clearRemote(kind) {
    const entry = streams.get(kind);
    streams.delete(kind);
    try { entry?.track?.stop?.(); } catch {}
    if (entry) log('remote subscription cleared', { media: kind });
    if (kind === 'audio') audioBlocked = false;
  }

  async function subscribe(peer, kind) {
    if (!isPeer(peer) || !kinds.includes(kind) || streams.has(kind)) return;
    peerPresent = true;
    peerSeen = true;
    const entry = {};
    streams.set(kind, entry);
    emit();
    try {
      await client.subscribe(peer, kind);
      if (stopped || streams.get(kind) !== entry) return;
      entry.track = kind === 'audio' ? peer.audioTrack : peer.videoTrack;
      if (!entry.track) throw new Error('Remote track unavailable');
      if (kind === 'video') entry.track.play(remotePlayer, { fit: 'contain', mirror: false });
      else entry.track.play();
      log('subscribed', { media: kind });
    } catch {
      if (!stopped && streams.get(kind) === entry) {
        clearRemote(kind);
        log('subscribe or playback failed', { media: kind }, true);
        message = 'Remote ' + kind + ' could not play. Ask the other participant to toggle their device.';
      }
    }
    if (!stopped) emit();
  }

  function bindClient() {
    listen(client, 'user-published', (peer, kind) => {
      if (!isPeer(peer) || !kinds.includes(kind)) return;
      log('remote media published', { media: kind });
      return subscribe(peer, kind);
    });
    if (onCaption) listen(client, 'stream-message', (uid, data) => {
      if (!stopped && phase === 'active') onCaption(Number(uid), data, access);
    });
    listen(client, 'user-unpublished', (peer, kind) => {
      if (!isPeer(peer) || !kinds.includes(kind)) return;
      log('remote media unpublished', { media: kind });
      clearRemote(kind);
      emit();
    });
    listen(client, 'user-joined', peer => {
      if (!isPeer(peer)) return;
      log('remote user joined');
      peerPresent = true;
      peerSeen = true;
      emit();
    });
    listen(client, 'user-left', peer => {
      if (!isPeer(peer)) return;
      log('remote user left');
      peerPresent = false;
      reconnecting.delete(Number(peer.uid));
      for (const kind of kinds) clearRemote(kind);
      emit();
    });
    listen(client, 'connection-state-change', next => {
      if (stopped) return;
      log('connection changed', { state: ['CONNECTING', 'CONNECTED', 'RECONNECTING', 'DISCONNECTING', 'DISCONNECTED'].includes(next) ? next : 'unknown' });
      connection = next;
      if (phase === 'active' && next === 'DISCONNECTED') {
        stop('The RTC connection ended. Reopen the device check to rejoin.');
        return;
      }
      emit();
    });
    const mediaConnection = (uid, recovering) => {
      const id = Number(uid);
      if (stopped || !access || (id !== access.uid && id !== access.peerUid)) return;
      if (recovering) reconnecting.add(id);
      else reconnecting.delete(id);
      emit();
    };
    listen(client, 'media-reconnect-start', uid => mediaConnection(uid, true));
    listen(client, 'media-reconnect-end', uid => mediaConnection(uid, false));
    listen(client, 'network-quality', stats => {
      if (stopped) return;
      reportNetwork(stats);
      const next = [stats.uplinkNetworkQuality, stats.downlinkNetworkQuality].some(value => value >= 4);
      if (next !== poorNetwork) { poorNetwork = next; emit(); }
    });
    listen(client, 'token-privilege-will-expire', () => {
      log('token expiring');
      if (roomUntil - validUntil > 1000 && validUntil - clock() <= 40000) return renew();
    });
    listen(client, 'token-privilege-did-expire', () => {
      log('token expired', {}, true);
      stop('RTC access expired. Reopen the device check if the consultation is still open.');
    });
    listen(sdk, 'autoplay-failed', () => {
      if (stopped || !streams.get('audio')?.track) return;
      audioBlocked = true;
      emit();
    });
  }

  function enableRemoteAudio() {
    const track = streams.get('audio')?.track;
    if (!track || stopped) return;
    try {
      audioBlocked = false;
      track.play();
    } catch { audioBlocked = true; }
    emit();
  }

  function syncDeadlines(grant, requestedAt) {
    const { serverTime, rtcExpiresAt, grantExpiresAt, endsAt } = grant;
    if (![serverTime, rtcExpiresAt, grantExpiresAt, endsAt].every(Number.isFinite) ||
        rtcExpiresAt > grantExpiresAt || grantExpiresAt > endsAt) throw new Error('Invalid consultation timing');
    validUntil = requestedAt + Math.min(rtcExpiresAt, grantExpiresAt) - serverTime;
    roomUntil = requestedAt + endsAt - serverTime;
    if (validUntil <= clock()) throw new Error('Consultation access already expired');
  }

  function scheduleTimers() {
    clearTimer(renewTimer);
    clearTimer(expiryTimer);
    const left = validUntil - clock();
    expiryTimer = setTimer(() => stop('Consultation access ended. Reopen the device check if the appointment is still available.'), left);
    if (roomUntil - validUntil > 1000 && left > 3000) {
      renewTimer = setTimer(renew, Math.max(3000, left - 35000));
    }
  }

  function denied(error) { return [400, 401, 403, 404, 409].includes(error?.status); }

  function renew() {
    if (stopped || phase !== 'active') return;
    if (renewal) return renewal;
    clearTimer(renewTimer);
    const requestedAt = clock();
    renewal = (async () => {
      try {
        const next = await request('renew', { grant: access.grant });
        if (stopped) return;
        if (next.uid !== access.uid || next.peerUid !== access.peerUid ||
            next.channel !== access.channel || next.grant !== access.grant) {
          stop('Consultation access changed. Return to your appointments.');
          return;
        }
        // Keep the old expiry watchdog in force until Agora accepts the replacement.
        await client.renewToken(next.token);
        if (stopped) return;
        log('token renewed');
        syncDeadlines(next, requestedAt);
        message = '';
        scheduleTimers();
        emit();
      } catch (error) {
        if (stopped) return;
        log('token renewal failed', {}, true);
        if (denied(error)) { stop('Consultation access is no longer valid. Return to your appointments.'); return; }
        message = 'Could not refresh call access. Retrying while the current access remains valid.';
        emit();
        if (validUntil - clock() > 5000) renewTimer = setTimer(renew, 4000);
      } finally { renewal = null; }
    })();
    return renewal;
  }

  function releaseGrant(grant) {
    return request('events', { grant, event: 'left' }, { keepalive: true }).catch(() => {});
  }

  async function join() {
    if (stopped || !state().canJoin) return;
    phase = 'joining';
    message = '';
    emit();
    try {
      const agora = await getSdk();
      if (stopped) return;
      const requestedAt = clock();
      const issued = await request('join', {});
      if (stopped) { await releaseGrant(issued.grant); return; }
      access = { grant: issued.grant, channel: issued.channel, uid: issued.uid, peerUid: issued.peerUid };
      syncDeadlines(issued, requestedAt);
      scheduleTimers();
      client = agora.createClient({ mode: 'rtc', codec: 'h264' });
      log('client initialized');
      bindClient();
      const joiningClient = client;
      await joiningClient.join(issued.appId, issued.channel, issued.token, issued.uid);
      if (stopped) { await Promise.resolve().then(() => joiningClient.leave()).catch(() => {}); return; }
      log('channel joined');
      connection = joiningClient.connectionState || 'CONNECTED';
      for (const peer of joiningClient.remoteUsers || []) {
        if (!isPeer(peer)) continue;
        peerPresent = true;
        peerSeen = true;
        if (peer.hasAudio) subscribe(peer, 'audio');
        if (peer.hasVideo) subscribe(peer, 'video');
      }
      const publishing = kinds.map(kind => media[kind]).filter(input => input.active && input.track)
        .map(input => ({ input, track: input.track }));
      if (publishing.length) {
        await joiningClient.publish(publishing.map(item => item.track));
        log('local media published', { trackCount: publishing.length });
        if (stopped) return;
        for (const { input, track } of publishing) {
          if (input.track === track) input.published = true;
          else await Promise.resolve().then(() => joiningClient.unpublish(track)).catch(() => {});
        }
      }
      if (stopped) return;
      const result = await request('events', { grant: access.grant, event: 'joined' });
      if (stopped) return;
      if (connection === 'DISCONNECTED') throw new Error('RTC disconnected during join');
      serverStatus = result.status;
      attended = true;
      startedAt = clock();
      phase = 'active';
      onActive?.(access);
      scheduleTimers();
      emit();
    } catch (error) {
      if (stopped) return;
      log('session startup failed', {}, true);
      stop(denied(error) ? 'This consultation is no longer available to join. Return to your appointments.' :
        'The consultation could not connect. Check your network or devices, then reopen the device check.');
    }
  }

  async function confirmable() {
    if (!state().canComplete || completing || stopped) return false;
    try {
      const { consultation } = await request('summary');
      if (stopped) return false;
      serverStatus = consultation.status;
      if (serverStatus === 'in_progress' && consultation.canJoin) return true;
      message = 'The appointment is not eligible for completion yet. Both participants must join first.';
    } catch {
      if (stopped) return false;
      message = 'Could not check completion eligibility. Try again or return to your appointments.';
    }
    emit();
    return false;
  }

  async function complete() {
    if (!state().canComplete || serverStatus !== 'in_progress' || completing || stopped) return;
    completing = true;
    emit();
    try {
      const result = await request('events', { grant: access.grant, event: 'completed' });
      if (stopped) return;
      if (result.status !== 'completed') throw new Error('Completion unconfirmed');
      stop('Consultation completed.', true);
    } catch (error) {
      if (stopped) return;
      if (error.status === 401 || error.status === 409) {
        stop('Consultation access ended. Return to your appointments to check its status.');
      } else {
        message = 'Completion was not confirmed. Refresh the appointment before trying again.';
      }
    } finally {
      completing = false;
      if (!stopped) emit();
    }
  }

  function stop(reason = '', finished = false) {
    if (stopped) return releasing;
    stopped = true;
    completed = finished;
    phase = reason ? 'ended' : 'closed';
    message = reason;
    connection = 'DISCONNECTED';
    peerPresent = false;
    poorNetwork = false;
    reconnecting.clear();
    clearTimer(renewTimer);
    clearTimer(expiryTimer);
    for (const detach of unbind.splice(0)) {
      try { detach(); } catch {}
    }
    for (const kind of kinds) { clearRemote(kind); dropInput(kind); }
    const oldClient = client;
    const grant = access?.grant;
    client = access = null;
    releasing = Promise.allSettled([
      oldClient && Promise.resolve().then(() => oldClient.leave()).then(() => log('channel left')).catch(error => {
        log('channel leave failed', {}, true);
        throw error;
      }),
      grant && !completed && releaseGrant(grant),
    ]).then(results => {
      log('session cleanup complete');
      return results;
    });
    emit();
    return releasing;
  }

  if (mediaDevices?.addEventListener) {
    mediaDevices.addEventListener('devicechange', scanDevices);
    unbind.push(() => mediaDevices.removeEventListener('devicechange', scanDevices));
  }
  scanDevices();
  return { state, toggle, selectDevice, level, join, renew, enableRemoteAudio, confirmable, complete, stop };
}

if (typeof module !== 'undefined') module.exports = { createConsultationRtc };
