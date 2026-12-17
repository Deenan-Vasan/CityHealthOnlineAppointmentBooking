'use strict';

window.CityHealthConsultation = (() => {
  const byId = id => document.getElementById(id);
  const dialog = byId('consultationDialog');
  const microphone = byId('consultationMicrophone');
  const camera = byId('consultationCamera');
  const joinButton = byId('consultationJoin');
  const closeButton = byId('consultationClose');
  const retryButton = byId('consultationRetry');
  const completeButton = byId('consultationComplete');
  const confirm = byId('consultationConfirm');
  const finishButton = byId('consultationFinish');
  const selectors = { audio: byId('consultationMicrophoneDevice'), video: byId('consultationCameraDevice') };
  const kindName = { audio: 'microphone', video: 'camera' };
  let current;

  function setText(id, value) {
    const element = byId(id);
    if (element.textContent !== value) element.textContent = value;
  }

  function callRequest(appointment, action, body, options) {
    const base = '/appointments/' + encodeURIComponent(appointment.id) + '/consultation';
    return window.CityHealthAuth.request(action === 'summary' ? base : base + '/' + action, body, options);
  }

  function deviceOptions(call, state, kind) {
    const select = selectors[kind];
    const devices = state.devices.filter(device => device.kind === (kind === 'audio' ? 'audioinput' : 'videoinput') && device.deviceId);
    const signature = JSON.stringify(devices.map(device => [device.deviceId, device.label]));
    if (call.options[kind] !== signature) {
      call.options[kind] = signature;
      const option = (value, label) => {
        const node = document.createElement('option');
        node.value = value;
        node.textContent = label;
        return node;
      };
      select.replaceChildren(option('', 'System default'), ...devices.map((device, index) =>
        option(device.deviceId, device.label || (kind === 'audio' ? 'Microphone ' : 'Camera ') + (index + 1))));
    }
    select.value = state.inputs[kind].deviceId;
  }

  function render(call, state) {
    if (current !== call) return;
    const preview = state.phase === 'preview';
    const joining = state.phase === 'joining';
    const active = state.phase === 'active';
    const ended = state.phase === 'ended';
    const recovering = active && (state.connection !== 'CONNECTED' || state.recoveringMedia);
    const canUseDevices = state.canCapture && (preview || (active && state.connection === 'CONNECTED'));
    const micOn = state.inputs.audio.active;
    const cameraOn = state.inputs.video.active;

    dialog.dataset.phase = state.phase;
    setText('consultationTitle', preview ? 'Check your devices' : 'Online consultation');
    setText('consultationStatus', ended && state.message ? state.message : (preview ? 'Ready for a device check' :
      joining ? 'Connecting to the consultation…' : recovering ? 'Reconnecting. Keep this window open.' :
      active ? 'Connected to the consultation room' : 'Consultation closed'));
    setText('consultationNotice', ended ? '' : state.message);
    setText('consultationNetwork', state.poorNetwork ? 'Network quality is low. Turning off your camera may help.' : '');
    setText('consultationLocalPlaceholder', preview ? 'Your camera preview is off' : 'Camera off');
    setText('consultationPeerStatus', state.peerPresent ?
      (recovering ? 'Reconnecting media…' : state.remoteVideo ? 'In the room' : 'In the room · video off or unavailable') :
      'Waiting for the other participant');
    setText('consultationRemotePlaceholder', joining ? 'Connecting…' :
      state.peerPresent ? (recovering ? 'Reconnecting media…' : 'Camera off or unavailable') :
      'Waiting for ' + call.peerName);
    byId('consultationRemotePanel').hidden = preview;
    byId('consultationRemotePlaceholder').hidden = state.remoteVideo;
    byId('consultationRemoteVideo').hidden = !state.remoteVideo;
    byId('consultationLocalPlaceholder').hidden = cameraOn;
    byId('consultationLocalVideo').hidden = !cameraOn;
    byId('consultationDuration').hidden = !active;
    byId('consultationIntro').hidden = !preview;
    byId('consultationMeterRow').hidden = !preview;
    byId('consultationAudioResume').hidden = !active || !state.audioBlocked;
    byId('consultationDeviceSettings').hidden = ended;
    joinButton.hidden = !preview;
    joinButton.disabled = !state.canJoin;
    retryButton.hidden = !ended || state.completed;
    closeButton.textContent = preview ? 'Back to appointments' : ended ? 'Close' : 'Leave consultation';
    setText('consultationMicrophone', preview ? (micOn ? 'Turn microphone off' : 'Test microphone') :
      micOn ? 'Mute microphone' : 'Unmute microphone');
    setText('consultationCamera', preview ? (cameraOn ? 'Turn camera off' : 'Preview camera') :
      cameraOn ? 'Turn camera off' : 'Turn camera on');

    for (const [kind, button, enabled] of [['audio', microphone, micOn], ['video', camera, cameraOn]]) {
      const { busy, error, hasTrack } = state.inputs[kind];
      button.disabled = !canUseDevices || busy;
      button.setAttribute('aria-pressed', String(enabled));
      selectors[kind].disabled = !canUseDevices || busy;
      deviceOptions(call, state, kind);
      setText('consultation-' + kind + '-status', error || (busy ? 'Checking ' + kindName[kind] + '…' :
        !state.canCapture ? 'Media devices are unavailable. You can still join with devices off.' :
        enabled ? (preview ? 'Access granted' : 'On') : preview ? 'Off. Select the button to check access.' :
        kind === 'audio' && hasTrack ? 'Muted. Your microphone is not transmitting.' : 'Off'));
    }
    completeButton.hidden = call.role !== 'doctor' || !active;
    completeButton.disabled = !state.canComplete || state.completing;
    if (!state.canComplete) confirm.hidden = true;
    finishButton.disabled = state.completing || !state.canComplete;
    call.scribe.sync();
  }

  function tick(call) {
    if (current !== call) return;
    const state = call.engine.state();
    const elapsed = state.startedAt === null ? 0 : Math.max(0, Math.floor((performance.now() - state.startedAt) / 1000));
    const minutes = Math.floor(elapsed / 60);
    setText('consultationDuration', String(minutes).padStart(2, '0') + ':' + String(elapsed % 60).padStart(2, '0'));
    byId('consultationMeter').value = call.engine.level();
  }

  function startEngine(call) {
    call.options = {};
    confirm.hidden = true;
    byId('scribePanel').open = false;
    call.scribe = window.createConsultationScribe({
      request: (action, body) => CityHealthAuth.request('/appointments/' + encodeURIComponent(call.appointment.id) + '/scribe' + action, body),
      role: call.role, phase: () => current === call ? call.engine.state().phase : 'ended',
    });
    const scope = call.role === 'doctor' ? 'Doctor' : 'Patient';
    call.engine = createConsultationRtc({
      onCaption: call.scribe.packet, onActive: call.scribe.setAccess,
      loadSdk: () => CityHealthAgora._loadSDK(),
      log: (event, fields, failed) => CityHealthRtcDiagnostics.log(scope, event, fields, failed),
      reportNetwork: CityHealthRtcDiagnostics.network(scope),
      request: (...args) => callRequest(call.appointment, ...args),
      mediaDevices: navigator.mediaDevices, role: call.role,
      localPlayer: byId('consultationLocalVideo'), remotePlayer: byId('consultationRemoteVideo'),
      notify: state => render(call, state),
    });
    render(call, call.engine.state());
  }

  function open(appointment, user) {
    if (current || !appointment?.consultation?.canJoin || !['patient', 'doctor'].includes(user?.role)) return;
    const call = {
      appointment, role: user.role, peerName: user.role === 'doctor' ? appointment.patientName : appointment.doctorName,
      opener: document.activeElement,
    };
    current = call;
    setText('consultationAppointment', [
      appointment.id, appointment.doctorName, window.CityHealthTime.format(appointment.startsAt),
    ].join(' · '));
    setText('consultationPeerName', call.peerName);
    setText('consultationLocalName', user.role === 'doctor' ? appointment.doctorName : appointment.patientName);
    startEngine(call);
    tick(call);
    call.ticker = setInterval(() => tick(call), 200);
    dialog.showModal();
    byId('consultationTitle').focus();
  }

  function release() {
    const call = current;
    if (!call) return;
    current = null;
    call.scribe.sync();
    clearInterval(call.ticker);
    call.engine.stop();
    byId('consultationMeter').value = 0;
    for (const id of ['consultationAppointment', 'consultationPeerName', 'consultationLocalName', 'consultationRemotePlaceholder']) {
      setText(id, '');
    }
    for (const select of Object.values(selectors)) select.replaceChildren();
    call.opener?.focus();
    window.dispatchEvent(new Event('cityhealth-appointments-changed'));
  }

  function close() {
    if (dialog.open) dialog.close();
    release();
  }

  microphone.addEventListener('click', () => current?.engine.toggle('audio'));
  camera.addEventListener('click', () => current?.engine.toggle('video'));
  for (const [kind, select] of Object.entries(selectors)) {
    select.addEventListener('change', () => current?.engine.selectDevice(kind, select.value));
  }
  joinButton.addEventListener('click', () => {
    if (current?.engine.state().canJoin) current.engine.join();
  });
  retryButton.addEventListener('click', async () => {
    const call = current;
    if (!call || retryButton.disabled) return;
    retryButton.disabled = true;
    try {
      await call.engine.stop();
      if (current !== call) return;
      const { consultation } = await callRequest(call.appointment, 'summary');
      if (current !== call) return;
      if (!consultation.canJoin) {
        setText('consultationStatus', 'This consultation is no longer available. Return to your appointments.');
        return;
      }
      startEngine(call);
    } catch {
      if (current === call) setText('consultationStatus', 'Could not check appointment access. Return to your appointments or try again.');
    } finally { retryButton.disabled = false; }
  });
  byId('consultationAudioResume').addEventListener('click', () => current?.engine.enableRemoteAudio());
  completeButton.addEventListener('click', async () => {
    const call = current;
    if (!call || completeButton.disabled) return;
    completeButton.disabled = true;
    const eligible = await call.engine.confirmable();
    if (current !== call) return;
    render(call, call.engine.state());
    if (eligible && call.engine.state().canComplete) {
      confirm.hidden = false;
      finishButton.focus();
    }
  });
  byId('consultationKeepOpen').addEventListener('click', () => {
    confirm.hidden = true;
    completeButton.focus();
  });
  finishButton.addEventListener('click', () => {
    if (!confirm.hidden) current?.engine.complete();
  });
  closeButton.addEventListener('click', close);
  dialog.addEventListener('close', release);
  window.addEventListener('pagehide', close);
  window.addEventListener('cityhealth-session', event => { if (!event.detail) close(); });
  return { open, close };
})();
