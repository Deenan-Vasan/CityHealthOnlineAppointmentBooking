'use strict';

const fetch = require('node-fetch');

const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const dialTimeoutMs = 45000;
const callbackFreeCallSeconds = 90;
const instructions = [
  'You are the automated CityHealth appointment assistant. Introduce yourself and say this is an administrative call.',
  'If this is voicemail, a phone menu, or the wrong recipient, call RecordReminder with the corresponding outcome and end.',
  'Do not leave any appointment information in voicemail. If the caller declines to continue, record rejected and end politely. Honor stop-calling requests immediately with opted_out.',
  'Never ask them to read out a password, one-time code, MRN, or any other secret. Calling a verified number does not establish who answered.',
  'Use only the tool response for the date, time, timezone, assigned doctor and consultation type. Repeat these details if asked.',
  'Ask for a clear confirmation before calling RecordReminder with confirmed, requested_reschedule or requested_cancellation. After the outcome is recorded, thank the patient and say goodbye.',
  'A reschedule or cancellation is a request only. Tell them to finish it in the authenticated CityHealth dashboard.',
  'Never give medical advice, discuss clinical data, or say the booking itself changed. Keep the call brief and speak the configured language.',
].join(' ');

class OutboundProviderError extends Error {
  constructor(status) {
    super('An outbound provider operation failed.');
    this.status = status;
  }
}

function createOutboundAgora({ agora, config, rtc, transport = fetch }) {
  const engine = agora.base + '/api/conversational-ai-agent/v2/projects/' + agora.appId;
  function request(url, authorization, method, body, timeout = 8000) {
    return Promise.resolve().then(async () => {
      const result = await transport(url, { method, redirect: 'error', signal: AbortSignal.timeout(timeout), size: 262144,
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body) });
      if (!result.ok) throw new OutboundProviderError(result.status);
      if (url.endsWith('/leave') || result.status === 204) return {};
      return result.json();
    }).catch(error => {
      if (error instanceof OutboundProviderError) throw error;
      throw new OutboundProviderError(0);
    });
  }
  const basic = 'Basic ' + Buffer.from(config.authId + ':' + config.authSecret).toString('base64');
  const agent = (path, method = 'GET', body) => request(engine + path, basic, method, body);
  const pstn = (body, timeout) => request(config.endpoint, config.authorization, 'POST', { appid: agora.appId, ...body }, timeout);
  const room = (attempt, expiresAt) => ({ channel: attempt.channel, expiresAt,
    participantUid: attempt.pstn_uid, agentUid: attempt.agent_uid });

  const greetings = {
    'en-IN': 'Hello, this is CityHealth’s AI appointment assistant.',
    'en-US': 'Hello, this is CityHealth’s AI appointment assistant.',
    'hi-IN': 'नमस्ते। मैं सिटीहेल्थ का स्वचालित सहायक हूँ। यह अपॉइंटमेंट की याद दिलाने के लिए कॉल है।',
    'ta-IN': 'வணக்கம். நான் சிட்டிஹெல்த் தானியங்கி உதவியாளர். இது சந்திப்பு நினைவூட்டல் அழைப்பு.',
  };
  const confirmationGreetings = {
    'en-IN': 'Hello, this is CityHealth’s AI appointment assistant.',
    'en-US': 'Hello, this is CityHealth’s AI appointment assistant.',
    'hi-IN': 'नमस्ते। मैं सिटीहेल्थ का स्वचालित अपॉइंटमेंट सहायक हूँ।',
    'ta-IN': 'வணக்கம். நான் சிட்டிஹெல்த் தானியங்கி சந்திப்பு உதவியாளர்.',
  };

  function tool(name, description, attempt, token, outcome) {
    const outcomes = ['confirmed','requested_reschedule','requested_cancellation','wrong_recipient','voicemail','opted_out','rejected'];
    return { type: 'function', function: { name, description,
      parameters: { type: 'object', additionalProperties: false, required: outcome ? ['outcome'] : [],
        properties: outcome ? { outcome: { type: 'string', enum: outcomes } } : {} } },
    server: { url: config.publicOrigin + '/webhooks/outbound-voice/' + (outcome ? 'outcome' : 'details'), method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, timeout_ms: 4000,
      body: { channel: attempt.channel, requestId: '{{tool_call_id}}', ...(outcome ? { outcome: '{{args.outcome}}' } : {}) } } };
  }

  async function startAgent(attempt, language, token, expiresAt, confirmationCall, demoCall) {
    const access = demoCall
      ? 'This is a controlled synthetic call. Once a person responds, use CheckReminder to get the approved synthetic appointment details. If the tool declines, end politely without disclosing details.'
      : 'Before giving appointment details, ask the person to sign in privately on the CityHealth website, open AI appointment calls, and select Confirm I’m on this call. Use CheckReminder after that step. If the tool declines or the person cannot authenticate, end politely without disclosing details.';
    const purpose = confirmationCall
      ? 'This call acknowledges a newly committed booking. After CheckReminder authorizes disclosure, say: “Your appointment with [doctor] has been successfully booked for [appointment and timeZone]. Your consultation type is [consultationType]. Is there anything you would like me to repeat about your appointment?” After acknowledgement, record confirmed, thank them and end politely. Do not ask them to confirm attendance.'
      : 'After CheckReminder authorizes disclosure, say: “This is a friendly reminder that your appointment with [doctor] is scheduled for [time and timeZone], approximately [minutesRemaining] minutes from now. Please be ready for your consultation. Would you like me to repeat your appointment details?” Use minutesRemaining from the current tool response. If the caller explicitly confirms attendance, record confirmed.';
    const opening = confirmationCall ? confirmationGreetings : greetings;
    const result = await agent('/join', 'POST', { name: attempt.channel, properties: {
      channel: attempt.channel, token: rtc.sign(room(attempt, expiresAt), 'agent'),
      agent_rtc_uid: String(attempt.agent_uid), remote_rtc_uids: [String(attempt.pstn_uid)], idle_timeout: 60,
      asr: { language },
      advanced_features: { enable_tools: true, enable_rtm: false },
      parameters: { opt_out: true },
      llm: { vendor: 'openai', url: 'https://api.openai.com/v1/chat/completions', api_key: agora.openAiKey,
        params: { model: 'gpt-4o', store: false, max_tokens: 240 },
        system_messages: [{ role: 'system', content: instructions + ' ' + access + ' ' + purpose + ' Use spoken language ' + language + '.' }],
        greeting_message: opening[language] || opening['en-IN'],
        tools: [tool('CheckReminder', demoCall ? 'Check whether the connected synthetic call can receive appointment details.' :
          'Only retrieve appointment details after the patient confirms the active call in the signed-in dashboard.', attempt, token, false),
          tool('RecordReminder', 'Record a clearly stated and confirmed reminder response. Opt out or report a wrong recipient or voicemail without seeking identity details.', attempt, token, true)],
      },
      tts: { vendor: 'murf', params: { api_key: agora.murfKey, base_url: 'wss://global.api.murf.ai/v1/speech/stream-input',
        locale: language, voiceId: config.languages[language], model: 'FALCON', rate: 0, pitch: 0, sample_rate: 24000 } },
    } });
    if (typeof result?.agent_id !== 'string' || !identifier.test(result.agent_id)) throw new OutboundProviderError(0);
    return result.agent_id;
  }

  async function queryAgent(id) {
    try { return (await agent('/agents/' + id)).status; }
    catch (error) { if (error.status === 404) return 'STOPPED'; throw error; }
  }

  async function findAgents(channel) {
    if (!/^cityhealth-reminder-[a-f0-9]{32}$/.test(channel)) throw new OutboundProviderError(0);
    const body = await agent('/agents?' + new URLSearchParams({ channel, state: '0,1,2,3' }));
    if (!Array.isArray(body.data?.list) || body.data.list.some(item => !identifier.test(item.agent_id || '')) ||
        (body.meta?.total > body.data.list.length)) throw new OutboundProviderError(0);
    return body.data.list.filter(item => item.channel === undefined || item.channel === channel).map(item => item.agent_id);
  }

  async function stopAgent(id) {
    try { await agent('/agents/' + id + '/leave', 'POST'); }
    catch (error) { if (error.status !== 404) throw error; }
  }

  async function pstnParticipantPresent(attempt, now) {
    const { channel, pstn_uid: uid, dialed_at: dialedAt } = attempt;
    if (!/^[a-f0-9]{32}$/i.test(agora.appId) || !/^cityhealth-reminder-[a-f0-9]{32}$/.test(channel) ||
        !Number.isInteger(uid) || uid < 1 || uid > 0xffffffff || !Number.isSafeInteger(dialedAt)) throw new OutboundProviderError(0);
    const url = agora.base + '/dev/v1/channel/user/property/' + agora.appId + '/' + uid + '/' + channel;
    const result = await request(url, basic, 'GET', undefined, 4000);
    const data = result?.data;
    if (result?.success !== true || typeof data?.in_channel !== 'boolean' ||
        (data.uid !== undefined && data.uid !== uid) || (data.appid !== undefined && data.appid !== agora.appId) ||
        (data.channel !== undefined && data.channel !== channel) || (data.channelName !== undefined && data.channelName !== channel)) {
      throw new OutboundProviderError(0);
    }
    if (!data.in_channel) return false;
    if (data.uid !== uid || ![1, 2].includes(data.role) || !Number.isSafeInteger(data.join) ||
        data.join < Math.floor(dialedAt / 1000) || data.join > Math.floor(now / 1000) + 5) throw new OutboundProviderError(0);
    return true;
  }

  function dial(attempt, to, expiresAt) {
    const sip = config.sip;
    const srtp = sip.srtp ?? (sip.transport === 'tls' ? 'true' : undefined);
    const route = sip.host + ':' + sip.port + ';transport=' + sip.transport + ';username=' + sip.username +
      ';password=' + sip.password + (srtp ? ';srtp=' + srtp : '');
    return pstn({ action: 'outbound', token: rtc.sign(room(attempt, expiresAt), 'patient'),
      channel: attempt.channel, uid: String(attempt.pstn_uid), from: sip.callerId, to, sip: route,
      region: sip.region, prompt: 'false', audio_scenario: '10',
      ...(attempt.callback_free ? { timeout: String(callbackFreeCallSeconds) } : { timeout: '120', webhook_url: config.relay }) }, dialTimeoutMs);
  }

  async function end(id) {
    try { return (await pstn({ action: 'endcall', callid: id })).success === true; }
    catch (error) { if (error.status === 404) return true; throw error; }
  }

  return { startAgent, queryAgent, findAgents, stopAgent, pstnParticipantPresent, dial, end };
}

module.exports = { createOutboundAgora, OutboundProviderError, identifier, dialTimeoutMs, callbackFreeCallSeconds };
