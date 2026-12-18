'use strict';

const { isPublicHttpsOrigin } = require('./public-origin');
const { phonePattern } = require('./whatsapp');
const gateway = 'https://sipcm.agora.io/v1/api/pstn';
const regions = new Set(['AREA_CODE_NA', 'AREA_CODE_EU', 'AREA_CODE_AS']);
const present = value => typeof value === 'string' && Boolean(value.trim()) && !/^YOUR_/.test(value);

function outboundVoiceConfig(env, agora, whatsapp, { isolatedDemo }) {
  const enabled = env.CITYHEALTH_OUTBOUND_VOICE_ENABLED === 'true';
  const dryRun = env.CITYHEALTH_OUTBOUND_VOICE_DRY_RUN !== 'false';
  const emergencyStop = env.CITYHEALTH_OUTBOUND_VOICE_EMERGENCY_STOP === 'true';
  const upper = name => env['CITYHEALTH_OUTBOUND_VOICE_' + name];
  const number = (name, fallback, minimum, maximum) => {
    const result = Number(upper(name) || fallback);
    if (!Number.isInteger(result) || result < minimum || result > maximum) throw new Error('Invalid outbound voice limits');
    return result;
  };
  const testNumbers = (upper('TEST_NUMBERS') || '').split(',').map(value => value.trim()).filter(Boolean);
  const countries = (upper('COUNTRY_PREFIXES') || '').split(',').map(value => value.trim()).filter(Boolean);
  if (testNumbers.some(value => !phonePattern.test(value)) || countries.some(value => !/^\+[1-9]\d{0,2}$/.test(value))) {
    throw new Error('Invalid outbound voice destination configuration');
  }
  const timeZone = upper('TIME_ZONE') || 'Asia/Kolkata';
  new Intl.DateTimeFormat('en-GB', { timeZone });
  const windowStart = number('START_HOUR', 9, 0, 23);
  const windowEnd = number('END_HOUR', 19, 1, 24);
  if (windowStart >= windowEnd) throw new Error('Invalid outbound voice calling window');
  const publicOrigin = upper('PUBLIC_ORIGIN') || 'https://cityhealth.example';
  const url = new URL(publicOrigin);
  const callbackFree = env.CITYHEALTH_DEV_PSTN_CALLBACK_FREE === 'true';
  const relay = callbackFree ? null : upper('GATEWAY_CALLBACK_URL') || publicOrigin + '/webhooks/outbound-voice/gateway';
  const relayUrl = relay && new URL(relay);
  if (url.origin !== publicOrigin || url.protocol !== 'https:' || (relayUrl && (relayUrl.protocol !== 'https:' ||
      relayUrl.search || relayUrl.hash || relayUrl.username || relayUrl.password))) throw new Error('Invalid outbound voice callback URL');
  const secret = upper('CONTROL_SECRET');
  const relaySecret = upper('GATEWAY_RELAY_SECRET');
  const sameOriginDemo = env.CITYHEALTH_DEV_PSTN_SAME_ORIGIN === 'true';
  if (callbackFree && (!isolatedDemo || sameOriginDemo || !upper('PUBLIC_ORIGIN') || !isPublicHttpsOrigin(publicOrigin) ||
      !present(secret) || secret.length < 32 || (enabled && (!env.CITYHEALTH_DEV_PSTN_FROM ||
        upper('LIVE_AUTHORIZED') !== 'true')))) {
    throw new Error('Callback-free PSTN requires an explicitly authorized isolated synthetic demo');
  }
  const pathSecret = env.CITYHEALTH_DEV_PSTN_GATEWAY_PATH_SECRET;
  if (sameOriginDemo && (!isolatedDemo || !isPublicHttpsOrigin(publicOrigin) ||
      !/^[a-f0-9]{64}$/.test(pathSecret || '') || upper('GATEWAY_CALLBACK_URL') !== publicOrigin + '/pstn/' + pathSecret ||
      !present(secret) || secret.length < 32 || !present(relaySecret) || relaySecret.length < 32 ||
      new Set([pathSecret, relaySecret, secret]).size !== 3 || (enabled && !env.CITYHEALTH_DEV_PSTN_FROM))) {
    throw new Error('Shared voice callbacks require isolated demo configuration and distinct credentials');
  }
  const endpoint = env.AGORA_PSTN_ENDPOINT || gateway;
  if (endpoint !== gateway) throw new Error('Unsupported Agora PSTN gateway origin');
  const authorization = env.AGORA_PSTN_AUTHORIZATION;
  const sip = {
    host: env.VOBIZ_SIP_HOST, port: Number(env.VOBIZ_SIP_PORT || 5061), transport: env.VOBIZ_SIP_TRANSPORT || 'tls',
    username: env.VOBIZ_SIP_USERNAME, password: env.VOBIZ_SIP_PASSWORD, callerId: env.VOBIZ_SIP_CALLER_ID,
    region: env.AGORA_PSTN_REGION || 'AREA_CODE_AS', srtp: env.VOBIZ_SIP_SRTP,
  };
  const authId = env.AGORA_OUTBOUND_CUSTOMER_ID || agora.customerId;
  const authSecret = env.AGORA_OUTBOUND_CUSTOMER_SECRET || agora.customerSecret;
  const languages = upper('LANGUAGES') ? JSON.parse(upper('LANGUAGES')) : { 'en-IN': agora.murfVoice || 'en-IN-shweta' };
  if (!languages || Array.isArray(languages) || typeof languages !== 'object' || !Object.keys(languages).length ||
      Object.entries(languages).some(([tag, voice]) => !/^[a-z]{2}-[A-Z]{2}$/.test(tag) || !/^[A-Za-z0-9_-]{1,64}$/.test(voice))) {
    throw new Error('Invalid outbound voice language map');
  }
  if (!regions.has(sip.region) || !['tls','tcp','udp'].includes(sip.transport) || ![undefined,'','true','false'].includes(sip.srtp) ||
      !Number.isInteger(sip.port) || sip.port < 1 || sip.port > 65535) throw new Error('Invalid SIP transport');
  if (callbackFree && sip.region !== 'AREA_CODE_AS') throw new Error('Callback-free PSTN requires AREA_CODE_AS');
  const safeSipPart = value => present(value) && !/[;\s\x00-\x1f\x7f]/.test(value) && value.length <= 128;
  const provisioned = upper('LIVE_AUTHORIZED') === 'true';
  const liveReady = Boolean(provisioned && agora.rtcEnabled && [authId, authSecret, agora.openAiKey, agora.murfKey].every(present) &&
    /^Basic [a-zA-Z0-9+/=]+$/.test(authorization || '') &&
    /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/.test(sip.host || '') && safeSipPart(sip.username) && safeSipPart(sip.password) &&
    phonePattern.test(sip.callerId || '') && countries.length && (present(agora.murfVoice) || upper('LANGUAGES')) &&
    isPublicHttpsOrigin(publicOrigin) && (callbackFree || (present(relaySecret) && relaySecret.length >= 32 &&
      upper('GATEWAY_CALLBACK_URL') && (relayUrl.origin !== url.origin || sameOriginDemo) && isPublicHttpsOrigin(relayUrl.origin))));
  if (enabled && (!whatsapp.key || !present(secret) || secret.length < 32 || (!dryRun && !liveReady))) {
    throw new Error('Incomplete outbound voice configuration');
  }
  return { enabled, dryRun, emergencyStop, liveReady, callbackFree, publicOrigin, relay, secret, relaySecret, endpoint, authorization, sip,
    authId, authSecret, testNumbers, countries, languages, timeZone, windowStart, windowEnd,
    maxAttempts: number('MAX_ATTEMPTS', 2, 1, 3), concurrency: number('CONCURRENCY', 1, 1, 10),
    cps: number('CPS', 1, 1, 5), daily: number('PATIENT_ATTEMPTS_PER_DAY', 2, 1, 4),
    policy: 'automated-appointment-voice-v2' };
}

module.exports = { outboundVoiceConfig };
