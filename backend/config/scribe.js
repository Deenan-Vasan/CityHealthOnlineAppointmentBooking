'use strict';

function scribeConfig(env, agora) {
  const enabled = env.CITYHEALTH_SCRIBE_ENABLED === 'true';
  const key = /^[a-f0-9]{64}$/i.test(env.CITYHEALTH_CLINICAL_KEY || '') ?
    Buffer.from(env.CITYHEALTH_CLINICAL_KEY, 'hex') : null;
  const languages = (env.AGORA_STT_LANGUAGES || 'en-US').split(',').map(item => item.trim());
  const model = env.CITYHEALTH_SCRIBE_MODEL || 'gpt-4o-2024-08-06';
  function number(name, fallback, max) {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid scribe settings');
    return value;
  }
  const transcriptDays = number('CITYHEALTH_TRANSCRIPT_DAYS', 7, 365);
  const summaryDays = number('CITYHEALTH_SUMMARY_DAYS', 90, 3650);
  const timeout = number('CITYHEALTH_SCRIBE_TIMEOUT_MS', 15000, 45000);
  const present = value => Boolean(value?.trim() && !value.startsWith('YOUR_'));
  if (env.CITYHEALTH_CLINICAL_KEY && !key && env.CITYHEALTH_CLINICAL_KEY !== 'YOUR_64_HEX_DIGIT_KEY') {
    throw new Error('Invalid clinical encryption key');
  }
  const openAiKey = env.CITYHEALTH_SCRIBE_OPENAI_KEY || agora.openAiKey;
  const canReachStt = agora.rtcEnabled && [agora.customerId, agora.customerSecret].every(present) && agora.base === 'https://api.agora.io';
  if (enabled && (!key || !canReachStt || !present(openAiKey) || languages.length > 4 ||
      languages.some(item => !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){1,3}$/.test(item)))) {
    throw new Error('Incomplete scribe configuration');
  }
  return { enabled, canReachStt, key, languages, model, openAiKey, transcriptDays, summaryDays, timeout,
    policy: '2026-12-v1:' + transcriptDays + ':' + summaryDays };
}

module.exports = { scribeConfig };
