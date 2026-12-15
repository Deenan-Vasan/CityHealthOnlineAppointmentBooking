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
    this._avatarVideoTrack = null; // Anam avatar remote video track
    this._avatarUid = null;
    this._avatarVideoContainer = null;
    this._audioElement = null;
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
      try { fn(data); } catch { console.error('[CityHealthAgora] Event handler failed.'); }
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
    this._setState('connecting');
    try {
      await CityHealthAgora._loadSDK();
      if (this._cancelled) return false;
      AgoraRTC.setLogLevel?.(4);
      AgoraRTC.disableLogUpload?.();
      const tokenRes = await this._post('/api/token', { flow });
      this._roomId = tokenRes.roomId;
      this._uid = tokenRes.uid;
      this._channelName = tokenRes.channel;
      this._agentUid = tokenRes.agentUid;
      this._avatarUid = String(tokenRes.avatarUid);
      if (this._cancelled) return false;
      this._client = AgoraRTC.createClient({ mode: 'rtc', codec: 'h264' });
      this._bindClientEvents();
      await this._client.join(tokenRes.appId, this._channelName, tokenRes.token, this._uid);
      if (this._cancelled) return false;
      this._localTrack = await AgoraRTC.createMicrophoneAudioTrack({
        encoderConfig: { sampleRate: this._cfg.AUDIO.SAMPLE_RATE, stereo: false },
      });
      if (this._cancelled) return false;
      await this._client.publish([this._localTrack]);
      if (this._cancelled) return false;
      const startup = await this._post('/api/agent/start', {
        roomId: this._roomId,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      });
      if (this._cancelled) return false;
      if (typeof startup?.agent_id !== 'string' || !startup.agent_id) throw new Error('Agent was not confirmed.');
      this._connected = true;
      this._setState('listening');
      this._emit('connected');
      return true;
    } catch (error) {
      if (!this._cancelled) {
        const message = error.status === 401 ? 'Sign in to use live voice.' :
          error.status === 409 ? 'Live voice could not start. A previous session may still be closing.' :
          'Live voice could not start. Try again in a moment.';
        this._emit('error', { message });
      }
      await Promise.all([this._releaseRoom(), this._cleanup()]);
      return false;
    }
  }

  stop() {
    if (this._stopPromise) return this._stopPromise;
    this._cancelled = true;
    this._startupRequest?.abort();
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
    if (roomId) await this._post('/api/agent/stop', { roomId }).catch(() => {});
  }

  async _renewToken(client) {
    const roomId = this._roomId;
    if (this._cancelled || !roomId) return;
    try {
      const { token } = await this._post('/api/token', { roomId });
      if (!this._cancelled && this._client === client && this._roomId === roomId) await client.renewToken(token);
    } catch {
      if (this._cancelled || this._client !== client) return;
      this._emit('error', { message: 'Connection lost. Reopen the voice session to continue.' });
      this.stop();
    }
  }

  /**
   * Mute or unmute the local microphone.
   * @param {boolean} muted
   */
  setMicMuted(muted) {
    this._micMuted = muted;
    if (this._localTrack) this._localTrack.setMuted(muted);
    this._emit('mic-muted', { muted });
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
    // Already loaded
    if (typeof AgoraRTC !== 'undefined') {
      CityHealthAgora._sdkReady = Promise.resolve();
      return CityHealthAgora._sdkReady;
    }
    // Already loading — return the in-flight promise
    if (CityHealthAgora._sdkReady) return CityHealthAgora._sdkReady;

    const AGORA_SDK_URL = 'https://download.agora.io/sdk/release/AgoraRTC_N-4.24.3.js';

    CityHealthAgora._sdkReady = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = AGORA_SDK_URL;
      const failed = () => {
        script.remove();
        CityHealthAgora._sdkReady = null;
        reject(new Error('Failed to load Agora RTC SDK'));
      };
      script.onload = () => {
        if (typeof AgoraRTC === 'undefined') failed();
        else resolve();
      };
      script.onerror = failed;
      document.head.appendChild(script);
    });

    return CityHealthAgora._sdkReady;
  }

  /* ============================================================
     Resume AudioContext after a user gesture (autoplay policy)
     Call this once the user has clicked/tapped anything.
     ============================================================ */
  static resumeAudioContext() {
    CityHealthAgora._resumeCtxStatic();
  }

  static _resumeCtxStatic() {
    try {
      // Try Agora's internal context first
      const agoraCtx = AgoraRTC.getAudioContext ? AgoraRTC.getAudioContext() : null;
      if (agoraCtx && agoraCtx.state === 'suspended') agoraCtx.resume();
    } catch {}
    try {
      // Also resume the global AudioContext used by the browser
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        const ctx = new Ctx();
        if (ctx.state === 'suspended') ctx.resume();
      }
    } catch {}
  }

  _showEnableAudioBtn() {
    if (document.getElementById('_ch_audio_btn_')) return;
    const btn = document.createElement('button');
    btn.id = '_ch_audio_btn_';
    btn.textContent = '🔊 Tap to enable agent audio';
    btn.style.cssText =
      'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);' +
      'background:#1d4ed8;color:#fff;border:none;border-radius:24px;' +
      'padding:12px 24px;font-size:15px;font-weight:600;cursor:pointer;z-index:9999;' +
      'box-shadow:0 4px 16px rgba(0,0,0,.25);';
    btn.onclick = async () => {
      await this._resumeAudioCtx();
      if (this._remoteTrack) {
        try { this._remoteTrack.setVolume(100); this._remoteTrack.play(); } catch {}
      }
      btn.remove();
    };
    document.body.appendChild(btn);
    // Auto-remove after 30s
    setTimeout(() => btn.remove(), 30000);
  }

  async _resumeAudioCtx() {
    // Try every known AudioContext path
    const paths = [
      () => AgoraRTC.getAudioContext && AgoraRTC.getAudioContext(),
    ];
    for (const getter of paths) {
      try {
        const ctx = getter();
        if (ctx && ctx.state === 'suspended') await ctx.resume();
      } catch {}
    }
    // Also create+resume a fresh AudioContext to unlock the browser
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        const ctx = new Ctx();
        if (ctx.state === 'suspended') await ctx.resume();
        else ctx.close();
      }
    } catch {}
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
      }
      return true;
    } catch (err) {
      return false;
    }
  }

  /* ============================================================
     RTC client event bindings
     ============================================================ */
  _bindClientEvents() {
    const c = this._client;

    // Handle browsers that block autoplay
    AgoraRTC.onAutoplayFailed = () => {
      this._showEnableAudioBtn();
    };

    c.on('user-published', async (user, mediaType) => {
      const remoteUid = String(user.uid);
      const isAvatar = remoteUid === this._avatarUid;
      const isAgent = remoteUid === String(this._agentUid);
      if (this._cancelled) return;
      if ((mediaType === 'video' && !isAvatar) || (mediaType === 'audio' && !isAgent && !isAvatar)) return;

      try {
        await c.subscribe(user, mediaType);
        if (this._cancelled || this._client !== c) return;

        if (mediaType === 'video') {
          const videoTrack = user.videoTrack;
          if (!videoTrack) {
            return;
          }

          this._avatarVideoTrack = videoTrack;
          this.replayAvatarVideo();
          return;
        }

        if (mediaType === 'audio' && user.audioTrack) {
          this._remoteAudio.set(remoteUid, user.audioTrack);
          await this._refreshRemoteAudio();
        }
      } catch {
        if (!this._cancelled) this._emit('error', { message: 'Remote media is unavailable.' });
      }
    });

    c.on('user-unpublished', (user, mediaType) => {
      if (mediaType === 'audio' && this._remoteAudio.delete(String(user.uid))) {
        void this._refreshRemoteAudio();
      }
      if (mediaType === 'video' && this._avatarVideoTrack) {
        const remoteUid = String(user.uid);
        if (remoteUid === this._avatarUid || user.videoTrack === this._avatarVideoTrack) {
          try { this._avatarVideoTrack.stop(); } catch {}
          this._avatarVideoTrack = null;
          this._avatarVideoContainer = null;
          const container = this._getAvatarContainer();
          if (container) container.classList.remove('has-avatar-video');
        }
      }
    });

    c.on('user-left', (user) => {
      const remoteUid = String(user.uid);
      if (this._remoteAudio.delete(remoteUid)) void this._refreshRemoteAudio();
      if (remoteUid === String(this._agentUid) && this._connected && !this._cancelled) {
        this._emit('error', { message: 'The live voice session has ended.' });
        void this.stop();
      }
      if (remoteUid === this._avatarUid && this._avatarVideoTrack) {
        try { this._avatarVideoTrack.stop(); } catch {}
        this._avatarVideoTrack = null;
        this._avatarVideoContainer = null;
        const container = this._getAvatarContainer();
        if (container) container.classList.remove('has-avatar-video');
      }
    });

    c.on('token-privilege-will-expire', () => this._renewToken(c));
    c.on('token-privilege-did-expire', () => {
      if (this._cancelled) return;
      this._emit('error', { message: 'Connection lost. Reopen the voice session to continue.' });
      this.stop();
    });

    // Accept transcripts and UI signals only from the assigned agent UID.
    c.on('stream-message', (uid, data) => {
      if (String(uid) !== String(this._agentUid) || this._cancelled) return;
      this._handleStreamMessage(data);
    });

    // Connection state changes
    c.on('connection-state-change', (curState, prevState) => {
      if (curState === 'DISCONNECTED' && this._connected && !this._cancelled) {
        this._emit('error', { message: 'Connection lost. Please try again.' });
        this.stop();
      }
    });

    // Network quality indicator
    c.on('network-quality', (stats) => {
      this._emit('network-quality', {
        uplink:   stats.uplinkNetworkQuality,
        downlink: stats.downlinkNetworkQuality,
      });
    });
  }

  async _refreshRemoteAudio() {
    // Anam publishes synchronized speech from the avatar UID. Keep one audio source active.
    const track = this._remoteAudio.get(this._avatarUid) ??
      this._remoteAudio.get(String(this._agentUid)) ?? null;
    if (this._cancelled || track === this._remoteTrack) return;
    this._stopVolumeMonitor();
    try { this._remoteTrack?.stop(); } catch {}
    this._remoteTrack = track;
    if (this._audioElement) this._audioElement.srcObject = null;
    if (!track) return;
    try {
      const audio = this._audioElement ?? document.createElement('audio');
      if (!this._audioElement) {
        this._audioElement = audio;
        audio.autoplay = true;
        audio.playsInline = true;
        audio.hidden = true;
        document.body.appendChild(audio);
      }
      audio.srcObject = new MediaStream([track.getMediaStreamTrack()]);
      await audio.play();
    } catch {
      await this._resumeAudioCtx();
      if (!this._cancelled && track === this._remoteTrack) {
        if (this._audioElement) this._audioElement.srcObject = null;
        try { track.play(); } catch {
          this._emit('error', { message: 'Remote audio is unavailable.' });
        }
      }
    }
    if (!this._cancelled && track === this._remoteTrack) this._startVolumeMonitor();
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
    this._stopVolumeMonitor();
    this._remoteAudio.clear();
    this._pendingChunks.clear();
    if (this._audioElement) {
      this._audioElement.srcObject = null;
      this._audioElement.remove();
      this._audioElement = null;
    }

    if (this._localTrack) {
      try { this._localTrack.stop(); } catch {}
      try { this._localTrack.close(); } catch {}
      this._localTrack = null;
    }
    if (this._remoteTrack) {
      try { this._remoteTrack.stop(); } catch {}
      this._remoteTrack = null;
    }
    if (this._avatarVideoTrack) {
      try { this._avatarVideoTrack.stop(); } catch {}
      this._avatarVideoTrack = null;
      this._avatarVideoContainer = null;
    }
    const avatarContainer = this._getAvatarContainer();
    if (avatarContainer) avatarContainer.classList.remove('has-avatar-video');
    if (this._client) {
      try { await this._client.leave(); } catch {}
      this._client = null;
    }

    this._agentUid    = null;
    this._connected   = false;
    this._micMuted    = false;
    this._channelName = null;
    this._setState('idle');
  }

  /* ============================================================
     Fetch helper with timeout
     ============================================================ */
  async _post(path, body) {
    const controller = new AbortController();
    const starting = path === '/api/agent/start';
    if (starting) this._startupRequest = controller;
    const timeout = starting ? (this._cfg.AGENT_START_TIMEOUT_MS ?? 60000) + 25000 : 15000;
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
        throw error;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
      if (starting) this._startupRequest = null;
    }
  }
}
