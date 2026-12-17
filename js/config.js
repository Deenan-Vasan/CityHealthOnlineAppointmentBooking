'use strict';

const CITYHEALTH_CONFIG = {
  SERVER_URL: '',
  LIVE_AGENT: false,
  RTC_LOG_LEVEL: 3,
  AGENT_START_TIMEOUT_MS: 60000,
  AUDIO: {
    SAMPLE_RATE: 16000,
    CHANNELS: 1,
    VOLUME_THRESHOLD: 0.06,
    SILENCE_FRAMES: 25,
    CHECK_INTERVAL_MS: 100,
  },
};

const CityHealthRtcDiagnostics = (() => {
  const configured = new WeakMap();
  const states = new Set(['DISCONNECTED', 'CONNECTING', 'CONNECTED', 'RECONNECTING', 'DISCONNECTING']);
  function log(scope, event, fields = {}, failed = false) {
    const level = CITYHEALTH_CONFIG.RTC_LOG_LEVEL;
    if (failed && level <= 3) console.error('[CityHealth RTC · ' + scope + '] ' + event, fields);
    else if (!failed && level <= 1) console.info('[CityHealth RTC · ' + scope + '] ' + event, fields);
  }
  function configure(sdk) {
    const level = CITYHEALTH_CONFIG.RTC_LOG_LEVEL;
    if (configured.get(sdk) === level) return sdk;
    sdk.setLogLevel?.(level);
    sdk.disableLogUpload?.();
    configured.set(sdk, level);
    log('SDK', 'configured', { version: /^\d+\.\d+\.\d+$/.test(sdk.VERSION) ? sdk.VERSION : 'unknown', level });
    return sdk;
  }
  function network(scope) {
    let previous;
    const quality = value => Number.isInteger(value) && value >= 0 && value <= 6 ? value : null;
    return stats => {
      const uplink = quality(stats.uplinkNetworkQuality);
      const downlink = quality(stats.downlinkNetworkQuality);
      const next = uplink + '/' + downlink;
      if (next !== previous) log(scope, 'network quality', { uplink, downlink });
      previous = next;
    };
  }
  return { configure, log, network, state: value => states.has(value) ? value : 'unknown' };
})();

CITYHEALTH_CONFIG._configReady = fetch('/api/config', { cache: 'no-store' })
  .then(response => response.ok ? response.json() : null)
  .then(config => {
    CITYHEALTH_CONFIG.LIVE_AGENT = config?.voiceEnabled === true;
    if (Number.isInteger(config?.agentStartupTimeoutMs)) {
      CITYHEALTH_CONFIG.AGENT_START_TIMEOUT_MS = config.agentStartupTimeoutMs;
    }
    if ([0, 1, 2, 3, 4].includes(config?.rtcLogLevel)) CITYHEALTH_CONFIG.RTC_LOG_LEVEL = config.rtcLogLevel;
  })
  .catch(() => {});

if (globalThis.AgoraRTC) {
  void CITYHEALTH_CONFIG._configReady.then(() => CityHealthRtcDiagnostics.configure(globalThis.AgoraRTC))
    .catch(() => CityHealthRtcDiagnostics.log('SDK', 'logging setup failed', {}, true));
}
