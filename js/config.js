'use strict';

const CITYHEALTH_CONFIG = {
  SERVER_URL: '',
  LIVE_AGENT: false,
  AUDIO: {
    SAMPLE_RATE: 16000,
    CHANNELS: 1,
    VOLUME_THRESHOLD: 0.06,
    SILENCE_FRAMES: 25,
    CHECK_INTERVAL_MS: 100,
  },
};

CITYHEALTH_CONFIG._configReady = fetch('/api/config', { cache: 'no-store' })
  .then(response => response.ok ? response.json() : null)
  .then(config => { CITYHEALTH_CONFIG.LIVE_AGENT = config?.voiceEnabled === true; })
  .catch(() => {});
