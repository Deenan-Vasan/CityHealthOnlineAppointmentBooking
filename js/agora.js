/**
 * CityHealth — Agora RTC + Conversational AI Client
 * agora.js
 *
 * Wraps:
 *   • Agora Web RTC SDK v4.x  (AgoraRTC global, lazy-loaded on first start())
 *   • Agora Conversational AI REST API (proxied through server.js)
 *
 * Usage:
 *   const agent = new CityHealthAgora(CITYHEALTH_CONFIG);
 *   agent.on('state-change',      ({ state })        => setWidgetState(state));
 *   agent.on('agent-transcript',  ({ text, final })  => updateAgentBubble(text));
 *   agent.on('user-transcript',   ({ text, final })  => updateUserBubble(text));
 *   agent.on('connected',         ()                 => showConnectedUI());
 *   agent.on('disconnected',      ()                 => showIdleUI());
 *   agent.on('error',             ({ message })      => showError(message));
 *
 *   await agent.start();   // joins channel + starts AI agent
 *   agent.setMicMuted(true/false);
 *   await agent.stop();    // stops agent + leaves channel
 */

'use strict';

class CityHealthAgora {

  /* ============================================================
     Constructor
     ============================================================ */
  constructor(config) {
    this._cfg         = config;
    this._client      = null;
    this._localTrack  = null;
    this._remoteTrack = null;      // remote audio track
    this._remoteAudio = new Map();
    this._publications = new Map();
    this._audioSuspended = false;
    this._bookingTimePending = false;
    this._avatarVideoTrack = null; // Anam avatar remote video track
    this._avatarUid = null;
    this._avatarVideoContainer = null;
    this._enableAudioButton = null;
    this._autoplayFailed = null;
    this._roomId = null;
    this._startPromise = null;
    this._stopPromise = null;
    this._cancelled = false;
    this._channelName = null;
    this._uid         = null;
    this._agentUid    = null;      // remote UID published by the AI agent
    this._volInterval    = null;
    this._silenceCount   = 0;
    this._pendingChunks  = new Map();  // for reassembling multi-part stream messages
    this._state       = 'idle';    // idle | connecting | listening | speaking | thinking
    this._handlers    = {};
    this._micMuted    = false;
    this._connected   = false;
  }

  /* ============================================================
     Minimal event emitter
     ============================================================ */
  on(event, fn) {
    if (!this._handlers[event]) this._handlers[event] = [];
    this._handlers[event].push(fn);
    return this;
  }

  off(event, fn) {
    if (!this._handlers[event]) return;
    this._handlers[event] = this._handlers[event].filter(h => h !== fn);
  }

  _emit(event, data = {}) {
    (this._handlers[event] || []).forEach(fn => {
      try { fn(data); } catch { this._logVoice('event handler failed', {}, true); }
    });
  }

  /* ============================================================
     Public API
     ============================================================ */

  /** Join the server-assigned RTC room, publish the microphone, and start the agent. */
  start(flow = 'widget') {
    if (this._connected || this._stopPromise) return Promise.resolve(false);
    if (!this._startPromise) {
      this._cancelled = false;
      this._startPromise = this._start(flow).finally(() => { this._startPromise = null; });
    }
    return this._startPromise;
  }

  async _start(flow) {
    this._flow = flow;
    this._setState('connecting');
    try {
      await CityHealthAgora._loadSDK();
      if (this._cancelled) return false;
      const tokenRes = await this._reserveRoom(flow);
      if (!tokenRes) return false;
      this._roomId = tokenRes.roomId;
      this._uid = tokenRes.uid;
      this._channelName = tokenRes.channel;
      this._agentUid = tokenRes.agentUid;
      this._avatarUid = String(tokenRes.avatarUid);
      if (this._cancelled) return false;
      this._client = AgoraRTC.createClient({ mode: 'rtc', codec: 'h264' });
      this._logVoice('client initialized');
      this._bindClientEvents();
      await this._client.join(tokenRes.appId, this._channelName, tokenRes.token, this._uid);
      this._logVoice('channel joined');
      if (this._cancelled) return false;
      this._localTrack = await AgoraRTC.createMicrophoneAudioTrack({
        AEC: true,
        encoderConfig: { sampleRate: this._cfg.AUDIO.SAMPLE_RATE, stereo: false },
      });
      if (this._cancelled) return false;
      const aec = this._localTrack.getMediaStreamTrack?.()?.getSettings?.()?.echoCancellation;
      this._logVoice('microphone created', { echoCancellation: typeof aec === 'boolean' ? aec : null });
      await this._client.publish([this._localTrack]);
      this._logVoice('microphone published');
      if (this._cancelled) return false;
      this._logVoice('agent starting');
      const startup = await this._post('/api/agent/start', {
        roomId: this._roomId,
        timeZone: window.CityHealthTime?.displayZone() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      if (this._cancelled) return false;
      if (typeof startup?.agent_id !== 'string' || !startup.agent_id) throw new Error('Agent was not confirmed.');
      this.bookingZone = startup.timeZone;
      this.availabilityVersion = startup.availabilityVersion;
      this.bookingLocalDate = startup.localDate;
      this._connected = true;
      this._logVoice('agent running');
      this._setState('listening');
      this._emit('connected');
      return true;
    } catch (error) {
      if (!this._cancelled) {
        this._logVoice('session startup failed', { httpStatus: Number.isInteger(error?.status) ? error.status : null }, true);
        const message = error.status === 401 ? 'Sign in to use live voice.' :
          error.status === 409 ? 'Live voice could not start. A previous session may still be closing.' :
          'Live voice could not start. Try again in a moment.';
        this._emit('error', { message });
      }
      await Promise.all([this._releaseRoom(), this._cleanup()]);
      return false;
    }
  }

  async _reserveRoom(flow) {
    // A previous leave can be accepted while Agora is still stopping the agent.
    // Only the room reservation is retried. The upstream join is issued once.
    for (let attempt = 0; !this._cancelled; attempt++) {
      try { return await this._post('/api/token', { flow }); }
      catch (error) {
        if (error.status !== 409 || attempt === 4) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }

  stop() {
    if (this._stopPromise) return this._stopPromise;
    this._cancelled = true;
    this._startupRequest?.abort();
    this._refreshRemoteAudio();
    this._removeEnableAudioButton();
    this._stopPromise = (async () => {
      await this._startPromise;
      try { await Promise.all([this._releaseRoom(), this._cleanup()]); }
      finally { this._emit('disconnected'); }
    })().finally(() => { this._stopPromise = null; });
    return this._stopPromise;
  }

  async _releaseRoom() {
    const roomId = this._roomId;
    this._roomId = null;
    if (roomId) {
      try {
        await this._post('/api/agent/stop', { roomId });
        this._logVoice('agent stop acknowledged');
      } catch { this._logVoice('agent stop request failed', {}, true); }
    }
  }

  async _renewToken(client) {
    const roomId = this._roomId;
    if (this._cancelled || !roomId) return;
    try {
      const { token } = await this._post('/api/token', { roomId });
      if (!this._cancelled && this._client === client && this._roomId === roomId) {
        await client.renewToken(token);
        this._logVoice('token renewed');
      }
    } catch {
      if (this._cancelled || this._client !== client) return;
      this._logVoice('token renewal failed', {}, true);
      this._emit('error', { message: 'Connection lost. Reopen the voice session to continue.' });
      this.stop();
    }
  }

  /**
   * Mute or unmute the local microphone.
   * @param {boolean} muted
   */
  async setMicMuted(muted) {
    this._micMuted = muted;
    if (this._localTrack) {
      try { await this._localTrack.setMuted(muted || this._bookingTimePending); }
      catch {
        if (!this._cancelled && this._localTrack) this._emit('error', { message: 'Could not change the microphone state.' });
        return;
      }
    }
    this._logVoice('microphone mute changed', { muted: Boolean(muted) });
    this._emit('mic-muted', { muted });
  }

  bookingSlots(doctorId, date) {
    const query = new URLSearchParams({ roomId: this._roomId, doctorId, date });
    return window.CityHealthAuth.request('/agent/booking-slots?' + query);
  }

  bookingReview({ doctor_id, slot_id, starts_at, availability_version }) {
    return this._post('/api/agent/booking-review', {
      roomId: this._roomId, doctorId: doctor_id, slotId: slot_id, startsAt: starts_at,
      availabilityVersion: availability_version,
    });
  }

  bookingDecline(proposalId) {
    return this._post('/api/agent/booking-decline', { roomId: this._roomId, proposalId });
  }

  bookingConfirm(proposalId, method, command) {
    return this._post('/api/agent/booking-confirm', { roomId: this._roomId, proposalId, method, command });
  }

  bookingReconcile(proposalId) {
    return this._post('/api/agent/booking-reconcile', { roomId: this._roomId, proposalId });
  }

  bookingResult(proposalId) {
    return window.CityHealthAuth.request('/agent/booking-result/' + encodeURIComponent(proposalId));
  }

  get remoteSpeechAudible() { return (this._remoteTrack?.getVolumeLevel() ?? 0) > 0.01; }

  async updateBookingTime(timeZone) {
    this._bookingTimePending = true;
    this._pendingChunks.clear();
    this._refreshRemoteAudio();
    await this._localTrack?.setMuted(true);
    const context = await this._post('/api/agent/booking-time', { roomId: this._roomId, timeZone });
    if (this._cancelled) return;
    this.applyBookingTime(context);
  }

  applyBookingTime(context) {
    this.bookingZone = context.timeZone;
    this.availabilityVersion = context.availabilityVersion;
    this.bookingLocalDate = context.localDate;
  }

  async resumeBookingTime() {
    if (this._cancelled) return;
    this._bookingTimePending = false;
    this._refreshRemoteAudio();
    await this._localTrack?.setMuted(this._micMuted);
  }

  /** Current mic mute state */
  get isMicMuted() { return this._micMuted; }

  /** Current agent interaction state */
  get state() { return this._state; }

  /** Whether an active session is running */
  get isConnected() { return this._connected; }

  /* ============================================================
     Lazy-load the Agora Web RTC SDK
     Call once; subsequent calls return the cached promise.
     ============================================================ */
  static _loadSDK() {
    // Already loading — return the in-flight promise
    if (CityHealthAgora._sdkReady) return CityHealthAgora._sdkReady;

    const AGORA_SDK_URL = 'https://download.agora.io/sdk/release/AgoraRTC_N-4.24.3.js';

    const loaded = typeof AgoraRTC !== 'undefined' ? Promise.resolve(AgoraRTC) : new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = AGORA_SDK_URL;
      const failed = () => {
        script.remove();
        reject(new Error('Failed to load Agora RTC SDK'));
      };
      script.onload = () => {
        if (typeof AgoraRTC === 'undefined') failed();
        else resolve(AgoraRTC);
      };
      script.onerror = failed;
      document.head.appendChild(script);
    });
    CityHealthAgora._sdkReady = loaded.then(async sdk => {
      if (typeof CityHealthRtcDiagnostics !== 'undefined') {
        await CITYHEALTH_CONFIG._configReady;
        CityHealthRtcDiagnostics.configure(sdk);
      }
      return sdk;
    }).catch(error => {
      CityHealthAgora._sdkReady = null;
      throw error;
    });
    return CityHealthAgora._sdkReady;
  }

  /* ============================================================
     Resume AudioContext after a user gesture (autoplay policy)
     Call this once the user has clicked/tapped anything.
     ============================================================ */
  static resumeAudioContext() {
    try {
      AgoraRTC.resumeAudioContext?.();
    } catch {}
  }

  _showEnableAudioBtn() {
    if (this._cancelled || this._audioSuspended || !this._remoteTrack || this._enableAudioButton) return;
    const btn = document.createElement('button');
    this._enableAudioButton = btn;
    btn.id = '_ch_audio_btn_';
    btn.type = 'button';
    btn.textContent = '🔊 Tap to enable agent audio';
    btn.style.cssText =
      'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);' +
      'background:#1d4ed8;color:#fff;border:none;border-radius:24px;' +
      'padding:12px 24px;font-size:15px;font-weight:600;cursor:pointer;z-index:9999;' +
      'box-shadow:0 4px 16px rgba(0,0,0,.25);';
    btn.onclick = () => {
      if (this._enableAudioButton !== btn) return;
      this._removeEnableAudioButton();
      if (this._cancelled || this._audioSuspended || !this._remoteTrack) return;
      CityHealthAgora.resumeAudioContext();
      // Retry only the currently selected SDK track within the user gesture.
      this._refreshRemoteAudio(true);
    };
    document.body.appendChild(btn);
  }

  _removeEnableAudioButton() {
    this._enableAudioButton?.remove();
    this._enableAudioButton = null;
  }


  _getAvatarContainer() {
    const candidates = Array.from(document.querySelectorAll(
      '.bf-screen.active .ch-avatar-video-container, .vf-page.active .ch-avatar-video-container, .booking-overlay.is-open .vf-page:not([style*="display: none"]) .ch-avatar-video-container, .ch-avatar-video-container'
    ));
    return candidates.find(el => {
      const r = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    }) || candidates[0] || null;
  }

  replayAvatarVideo() {
    if (!this._avatarVideoTrack) return false;
    const container = this._getAvatarContainer();
    if (!container) return false;
    try {
      container.classList.add('has-avatar-video');
      if (this._avatarVideoContainer !== container || !container.querySelector('video')) {
        try { this._avatarVideoTrack.stop(); } catch {}
        this._avatarVideoTrack.play(container);
        this._avatarVideoContainer = container;
        this._logVoice('video playback started', { role: 'avatar' });
      }
      return true;
    } catch (err) {
      this._logVoice('video playback failed', { role: 'avatar' }, true);
      return false;
    }
  }

  /* ============================================================
     RTC client event bindings
     ============================================================ */
  _bindClientEvents() {
    const c = this._client;
    const current = () => !this._cancelled && this._client === c;
    const reportNetwork = typeof CityHealthRtcDiagnostics === 'undefined' ? null : CityHealthRtcDiagnostics.network(this._logScope());

    this._autoplayFailed = () => { if (current()) this._showEnableAudioBtn(); };
    AgoraRTC.on?.('autoplay-failed', this._autoplayFailed);

    c.on('user-published', async (user, mediaType) => {
      const remoteUid = String(user.uid);
      const isAvatar = remoteUid === this._avatarUid;
      const isAgent = remoteUid === String(this._agentUid);
      if (!current() || !['audio', 'video'].includes(mediaType)) return;
      const details = { media: mediaType, role: this._remoteRole(remoteUid) };
      this._logVoice('remote media published', details);
      if ((mediaType === 'video' && !isAvatar) || (mediaType === 'audio' && !isAgent && !isAvatar)) return;
      const key = mediaType + ':' + remoteUid;
      if (this._publications.has(key)) return;
      const publication = {};
      this._publications.set(key, publication);

      try {
        await c.subscribe(user, mediaType);
        if (!current() || this._publications.get(key) !== publication) return;
        this._logVoice('subscribed', details);

        if (mediaType === 'video') {
          const videoTrack = user.videoTrack;
          if (!videoTrack) {
            this._publications.delete(key);
            return;
          }

          this._avatarVideoTrack = videoTrack;
          this.replayAvatarVideo();
          return;
        }

        if (mediaType === 'audio' && user.audioTrack) {
          this._remoteAudio.set(remoteUid, user.audioTrack);
          this._refreshRemoteAudio();
        } else if (mediaType === 'audio') {
          this._publications.delete(key);
        }
      } catch {
        if (!current() || this._publications.get(key) !== publication) return;
        this._publications.delete(key);
        this._logVoice('subscribe failed', details, true);
        this._emit('error', { message: 'Remote media is unavailable.' });
      }
    });

    c.on('user-unpublished', (user, mediaType) => {
      if (!current() || !['audio', 'video'].includes(mediaType)) return;
      this._logVoice('remote media unpublished', { media: mediaType, role: this._remoteRole(String(user.uid)) });
      this._forgetPublication(String(user.uid), mediaType);
    });

    c.on('user-joined', user => {
      if (current()) this._logVoice('remote user joined', { role: this._remoteRole(String(user.uid)) });
    });

    c.on('user-left', (user) => {
      if (!current()) return;
      const remoteUid = String(user.uid);
      this._logVoice('remote user left', { role: this._remoteRole(remoteUid) });
      if (remoteUid === String(this._agentUid) && this._connected && !this._audioSuspended) {
        this._emit('error', { message: 'The live voice session has ended.' });
        void this.stop();
      }
      this._forgetPublication(remoteUid, 'audio');
      this._forgetPublication(remoteUid, 'video');
    });

    c.on('token-privilege-will-expire', () => {
      if (!current()) return;
      this._logVoice('token expiring');
      return this._renewToken(c);
    });
    c.on('token-privilege-did-expire', () => {
      if (!current()) return;
      this._logVoice('token expired', {}, true);
      this._emit('error', { message: 'Connection lost. Reopen the voice session to continue.' });
      this.stop();
    });

    // Accept transcripts and UI signals only from the assigned agent UID.
    c.on('stream-message', (uid, data) => {
      if (!current() || this._bookingTimePending || String(uid) !== String(this._agentUid)) return;
      this._handleStreamMessage(data);
    });

    // Connection state changes
    c.on('connection-state-change', (curState, prevState) => {
      if (!current()) return;
      if (typeof CityHealthRtcDiagnostics !== 'undefined') {
        this._logVoice('connection changed', { state: CityHealthRtcDiagnostics.state(curState), previous: CityHealthRtcDiagnostics.state(prevState) });
      }
      if (curState === 'RECONNECTING' || curState === 'CONNECTED') {
        this._audioSuspended = curState === 'RECONNECTING';
        this._refreshRemoteAudio();
      }
      if (curState === 'DISCONNECTED' && this._connected) {
        this._emit('error', { message: 'Connection lost. Please try again.' });
        this.stop();
      }
    });

    // Network quality indicator
    c.on('network-quality', (stats) => {
      if (!current()) return;
      reportNetwork?.(stats);
      this._emit('network-quality', {
        uplink:   stats.uplinkNetworkQuality,
        downlink: stats.downlinkNetworkQuality,
      });
    });
  }

  _forgetPublication(uid, mediaType) {
    if (this._publications.delete(mediaType + ':' + uid)) {
      this._logVoice('remote subscription cleared', { media: mediaType, role: this._remoteRole(uid) });
    }
    if (mediaType === 'audio' && this._remoteAudio.delete(uid)) this._refreshRemoteAudio();
    if (mediaType === 'video' && uid === this._avatarUid) {
      try { this._avatarVideoTrack?.stop(); } catch {}
      this._avatarVideoTrack = null;
      this._avatarVideoContainer?.classList.remove('has-avatar-video');
      this._avatarVideoContainer = null;
    }
  }

  _remoteRole(uid) {
    return uid === this._avatarUid ? 'avatar' : uid === String(this._agentUid) ? 'agent' : 'other';
  }

  _logScope() {
    return this._flow === 'booking' ? 'HealthBook AI' : 'Homepage AI';
  }

  _logVoice(event, fields, failed) {
    if (typeof CityHealthRtcDiagnostics === 'undefined') return;
    CityHealthRtcDiagnostics.log(fields?.role === 'avatar' ? 'Avatar' : this._logScope(), event, fields, failed);
  }

  _refreshRemoteAudio(retry = false) {
    // This switch is synchronous. Pending subscriptions can only offer a track,
    // and SDK autoplay recovery uses the same stop-before-play path.
    const avatar = this._remoteAudio.get(this._avatarUid);
    const agent = this._remoteAudio.get(String(this._agentUid));
    const track = this._cancelled || this._audioSuspended || this._bookingTimePending ? null : avatar ?? agent ?? null;
    if (!retry && track === this._remoteTrack) return;
    this._stopVolumeMonitor();
    try { this._remoteTrack?.stop(); }
    catch {
      this._removeEnableAudioButton();
      if (!this._cancelled) this._emit('error', { message: 'Could not switch the voice audio source.' });
      return;
    }
    this._remoteTrack = track;
    const role = track ? (track === avatar ? 'avatar' : 'agent') : null;
    this._logVoice('audio selection', {
      role, playback: track ? 'agora-sdk' : null, retry,
    });
    if (!track) this._removeEnableAudioButton();
    if (!track) return;
    try {
      track.play();
      this._startVolumeMonitor();
    } catch {
      this._showEnableAudioBtn();
    }
  }

  /* ============================================================
     Volume-based agent state detection
     ============================================================ */
  _startVolumeMonitor() {
    this._stopVolumeMonitor();
    const { VOLUME_THRESHOLD, SILENCE_FRAMES, CHECK_INTERVAL_MS } = this._cfg.AUDIO;

    const MIN_SPEAKING_FRAMES = 4;
    const HOLD_FRAMES         = 20;
    let   speakingFrames      = 0;
    let   lastSoundTime       = 0;

    this._volInterval = setInterval(() => {
      if (!this._remoteTrack) return;
      const vol = this._remoteTrack.getVolumeLevel();

      if (vol > VOLUME_THRESHOLD) {
        this._silenceCount = 0;
        speakingFrames     = Math.min(speakingFrames + 1, MIN_SPEAKING_FRAMES + 1);
        lastSoundTime      = Date.now();

        if (speakingFrames >= MIN_SPEAKING_FRAMES && this._state !== 'speaking') {
          this._setState('speaking');
        }
      } else {
        speakingFrames = Math.max(0, speakingFrames - 1);
        this._silenceCount++;

        const msInSilence = Date.now() - lastSoundTime;
        const holdExpired = msInSilence >= HOLD_FRAMES * CHECK_INTERVAL_MS;

        if (this._silenceCount >= SILENCE_FRAMES &&
            holdExpired &&
            this._state === 'speaking') {
          this._setState('listening');
        }
      }
    }, CHECK_INTERVAL_MS);
  }

  _stopVolumeMonitor() {
    if (this._volInterval) {
      clearInterval(this._volInterval);
      this._volInterval = null;
    }
    this._silenceCount = 0;
  }

  /* ============================================================
     Stream message parser
     ============================================================ */
  _acceptDatastreamChunk(raw) {
    const sep = raw.indexOf('|');
    if (sep === -1) return null;
    const parts = raw.split('|');
    if (parts.length !== 4) return null;

    const [messageId, partIndexRaw, totalRaw, base64Part] = parts;
    const partIndex = Number(partIndexRaw) - 1;
    const total     = Number(totalRaw);

    if (!messageId || messageId.length > 128 || !Number.isInteger(partIndex) ||
        !Number.isInteger(total) || partIndex < 0 || total < 1 || partIndex >= total || total > 128) return null;
    if (!this._pendingChunks.has(messageId) && this._pendingChunks.size >= 32) return null;

    const chunks = this._pendingChunks.get(messageId) ?? new Array(total).fill('');
    if (chunks.length !== total) return null;
    chunks[partIndex] = base64Part;
    this._pendingChunks.set(messageId, chunks);

    if (chunks.some(c => !c)) return null;

    this._pendingChunks.delete(messageId);
    try {
      const bytes = Uint8Array.from(atob(chunks.join('')), c => c.charCodeAt(0));
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch { return null; }
  }

  _handleStreamMessage(rawData) {
    const raw = new TextDecoder('utf-8').decode(rawData);

    let msg = this._acceptDatastreamChunk(raw);
    if (!msg) {
      try { msg = JSON.parse(raw); } catch { return; }
    }


    const obj = msg.object || msg.data_type || msg.type || '';

    /* ── _publish_message UI signal from LLM tool call ── */
    if (obj === 'message.user') {
      try {
        const content = typeof msg.content === 'string' ? JSON.parse(msg.content) : msg.content;
        if (content && content.type === 'ui_signal') {
          this._emit('ui-signal', content);
          return;
        }
      } catch {}
    }

    /* ── Agent transcript ─────────────────────────────── */
    if (obj === 'agent.transcription' || obj === 'assistant.transcription' || obj === 'agent_text') {
      const text  = msg.text || msg.content || '';
      const final = msg.quiet !== true && msg.final !== false;
      if (text) {
        this._emit('agent-transcript', { text, final, turnId: msg.turn_id });
        if (this._state !== 'speaking') this._setState('speaking');
      }
    }

    /* ── User transcript ──────────────────────────────── */
    if (obj === 'user.transcription' || obj === 'user_text') {
      const text  = msg.text || msg.content || '';
      const final = msg.final === true;
      if (text) {
        this._emit('user-transcript', { text, final, turnId: msg.turn_id });
        if (!final && this._state !== 'thinking') this._setState('thinking');
        if (final) this._setState('listening');
      }
    }

    /* ── Agent state signals ──────────────────────────── */
    if (obj === 'agent.state' || obj === 'assistant.state') {
      const s = msg.state;
      if (['idle','listening','speaking','thinking'].includes(s)) this._setState(s);
    }

    /* ── Interrupt / barge-in ─────────────────────────── */
    if (obj === 'agent.interrupted' || obj === 'assistant.interrupted') {
      this._setState('listening');
      this._emit('agent-interrupted', {});
    }

    /* ── Turn end ─────────────────────────────────────── */
    if (obj === 'agent.turn_end' || obj === 'assistant.turn_end') {
      this._setState('listening');
      this._emit('turn-end', { turnId: msg.turn_id });
    }
  }

  /* ============================================================
     State management
     ============================================================ */
  _setState(newState) {
    if (this._state === newState) return;
    const prev = this._state;
    this._state = newState;
    this._emit('state-change', { state: newState, prev });
  }

  /* ============================================================
     Cleanup
     ============================================================ */
  async _cleanup() {
    this._audioSuspended = true;
    this._refreshRemoteAudio();
    this._stopVolumeMonitor();
    this._remoteAudio.clear();
    this._publications.clear();
    this._pendingChunks.clear();
    this._removeEnableAudioButton();
    if (this._autoplayFailed) {
      AgoraRTC.off?.('autoplay-failed', this._autoplayFailed);
      this._autoplayFailed = null;
    }

    if (this._localTrack) {
      try { this._localTrack.stop(); } catch {}
      try { this._localTrack.close(); } catch {}
      this._localTrack = null;
      this._logVoice('microphone closed');
    }
    if (this._avatarVideoTrack) {
      try { this._avatarVideoTrack.stop(); } catch {}
      this._avatarVideoTrack = null;
      this._avatarVideoContainer = null;
      this._logVoice('video stopped', { role: 'avatar' });
    }
    const avatarContainer = this._getAvatarContainer();
    if (avatarContainer) avatarContainer.classList.remove('has-avatar-video');
    if (this._client) {
      this._client.removeAllListeners?.();
      try {
        await this._client.leave();
        this._logVoice('channel left');
      } catch { this._logVoice('channel leave failed', {}, true); }
      this._client = null;
    }

    this._agentUid    = null;
    this._connected   = false;
    this._audioSuspended = false;
    this._bookingTimePending = false;
    this._micMuted    = false;
    this._channelName = null;
    this._setState('idle');
    this._logVoice('session cleanup complete');
  }

  /* ============================================================
     Fetch helper with timeout
     ============================================================ */
  async _post(path, body) {
    const controller = new AbortController();
    const starting = path === '/api/agent/start';
    if (starting) this._startupRequest = controller;
    const timeout = starting ? (this._cfg.AGENT_START_TIMEOUT_MS ?? 60000) + 25000 :
      ['/api/agent/booking-time', '/api/agent/booking-review', '/api/agent/booking-confirm'].includes(path) ? 35000 : 15000;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(this._cfg.SERVER_URL + path, {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' },
        body: JSON.stringify(body), keepalive: path === '/api/agent/stop',
      });
      if (!res.ok) {
        const error = new Error('Voice request failed.');
        error.status = res.status;
        if (path === '/api/agent/booking-confirm' && res.status === 409) {
          error.bookingContext = await res.json().catch(() => ({}));
        }
        throw error;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
      if (starting) this._startupRequest = null;
    }
  }
}
