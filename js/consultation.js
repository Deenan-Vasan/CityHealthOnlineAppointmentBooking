'use strict';

window.CityHealthConsultation = (() => {
  const dialog = document.getElementById('consultationDialog');
  const status = document.getElementById('consultationStatus');
  const video = document.getElementById('consultationRemoteVideo');
  const cameraButton = document.getElementById('consultationCamera');
  const completeButton = document.getElementById('consultationComplete');
  let current;

  const api = (call, action, body, options) => window.CityHealthAuth.request(
    '/appointments/' + call.bookingId + '/consultation/' + action, body, options);
  function update(message) { status.textContent = message; }

  async function release(call, completed = false) {
    if (!call || call.closing) return;
    call.closing = true;
    for (const track of [call.mic, call.camera]) {
      if (track) { track.stop(); track.close(); }
    }
    await Promise.allSettled([
      call.client?.leave(),
      call.grant && !completed ? api(call, 'events', { grant: call.grant, event: 'left' }, { keepalive: true }) : null,
    ]);
  }

  async function open(bookingId, user) {
    if (current) return;
    const call = { bookingId, user };
    current = call;
    cameraButton.disabled = true;
    cameraButton.textContent = 'Turn camera on';
    completeButton.hidden = user.role !== 'doctor';
    completeButton.disabled = true;
    update('Connecting to your consultation…');
    dialog.showModal();
    try {
      const grant = await api(call, 'join', {});
      call.grant = grant.grant;
      if (current !== call) {
        await api(call, 'events', { grant: call.grant, event: 'left' }).catch(() => {});
        return;
      }
      await CityHealthAgora._loadSDK();
      if (current !== call) return;
      AgoraRTC.setLogLevel?.(4);
      AgoraRTC.disableLogUpload?.();
      const client = AgoraRTC.createClient({ mode: 'rtc', codec: 'h264' });
      call.client = client;
      client.on('user-published', async (peer, mediaType) => {
        if (current !== call || Number(peer.uid) !== grant.peerUid) return;
        try {
          await client.subscribe(peer, mediaType);
          if (current !== call) return;
          if (mediaType === 'audio') peer.audioTrack?.play();
          if (mediaType === 'video') peer.videoTrack?.play(video);
        } catch {
          if (current === call) update('Remote media could not be played.');
        }
      });
      client.on('token-privilege-will-expire', async () => {
        if (current !== call || call.renewing) return;
        call.renewing = true;
        try {
          const renewed = await api(call, 'renew', { grant: call.grant });
          if (current === call) await client.renewToken(renewed.token);
        } catch {
          if (current === call) {
            update('Consultation access ended. Close this window to return to appointments.');
            await release(call);
          }
        } finally { call.renewing = false; }
      });
      client.on('token-privilege-did-expire', () => {
        if (current !== call || call.closing) return;
        update('Consultation access expired.');
        release(call);
      });
      await client.join(grant.appId, grant.channel, grant.token, grant.uid);
      if (current !== call) { await client.leave(); return; }
      const mic = await AgoraRTC.createMicrophoneAudioTrack();
      if (current !== call || call.closing) { mic.stop(); mic.close(); return; }
      call.mic = mic;
      await client.publish([mic]);
      if (current !== call || call.closing) return;
      await api(call, 'events', { grant: call.grant, event: 'joined' });
      if (current !== call || call.closing) return;
      update('Connected to the consultation.');
      cameraButton.disabled = false;
      completeButton.disabled = false;
    } catch (error) {
      if (current === call) {
        update(error.status === 409 ? 'This consultation is not open or is already active in another session.' :
          'Unable to join. Check appointment access, Agora configuration, and microphone permission.');
        await release(call);
      }
    }
  }

  cameraButton.addEventListener('click', async () => {
    const call = current;
    if (!call || call.closing) return;
    cameraButton.disabled = true;
    try {
      if (call.camera) {
        const camera = call.camera;
        call.camera = null;
        try { await call.client.unpublish([camera]); } finally { camera.stop(); camera.close(); }
        cameraButton.textContent = 'Turn camera on';
      } else {
        const camera = await AgoraRTC.createCameraVideoTrack();
        if (current !== call || call.closing) { camera.stop(); camera.close(); return; }
        call.camera = camera;
        try { await call.client.publish([camera]); }
        catch (error) { camera.stop(); camera.close(); call.camera = null; throw error; }
        cameraButton.textContent = 'Turn camera off';
      }
    } catch {
      if (current === call) update('Camera unavailable. The audio call can continue.');
    } finally {
      if (current === call && !call.closing) cameraButton.disabled = false;
    }
  });

  completeButton.addEventListener('click', async () => {
    const call = current;
    if (!call || call.closing) return;
    completeButton.disabled = true;
    try {
      await api(call, 'events', { grant: call.grant, event: 'completed' });
      if (current === call) { await release(call, true); dialog.close(); }
    } catch {
      if (current === call) {
        update('Both participants must join before the consultation can be completed.');
        completeButton.disabled = false;
      }
    }
  });
  document.getElementById('consultationClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', async () => {
    const call = current;
    current = null;
    await release(call);
    window.dispatchEvent(new Event('cityhealth-appointments-changed'));
  });

  function close() { if (dialog.open) dialog.close(); }
  window.addEventListener('pagehide', () => release(current));
  return { open, close };
})();
