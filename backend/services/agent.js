'use strict';

const fetch = require('node-fetch');
const { HttpError } = require('../middleware/security');
const { buildTodayAvailabilityContext } = require('../config/roster');
const prompts = require('../config/agent-prompts');

const agentIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const agentStatuses = ['IDLE', 'STARTING', 'RUNNING', 'STOPPING', 'STOPPED', 'FAILED'];

function createAgentService({ config, rtc, transport = fetch, clock }) {
  const url = config.base + '/api/conversational-ai-agent/v2/projects/' + config.appId;

  async function request(path, method = 'GET', payload) {
    try {
      const response = await transport(url + path, {
        method, redirect: 'error', size: 256 * 1024, signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: 'Basic ' + Buffer.from(config.customerId + ':' + config.customerSecret).toString('base64'),
          'Content-Type': 'application/json',
        },
        body: payload && JSON.stringify(payload),
      });
      if (!response.ok) {
        if (method === 'POST' && path.endsWith('/leave') && response.status === 404) return {};
        throw new Error('Upstream failure');
      }
      return path.endsWith('/leave') ? {} : await response.json();
    } catch {
      throw new HttpError(502, 'The voice service is temporarily unavailable.');
    }
  }

  async function start(room) {
    const booking = room.flow === 'booking';
    const systemPrompt = booking ? prompts.BOOKING_SYSTEM_PROMPT : prompts.AGENT_SYSTEM_PROMPT;
    const greeting = booking ? prompts.BOOKING_GREETING : prompts.AGENT_GREETING;
    const now = new Date(clock());
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: room.timeZone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23',
    }).formatToParts(now);
    const hour = Number(parts.find(part => part.type === 'hour').value);
    const minute = Number(parts.find(part => part.type === 'minute').value);
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone: room.timeZone, dateStyle: 'full', timeStyle: 'short',
    }).format(now);
    const payload = {
      name: room.channel,
      properties: {
        channel: room.channel,
        token: rtc.sign(room, 'agent'),
        agent_rtc_uid: String(room.agentUid),
        remote_rtc_uids: [String(room.participantUid)],
        idle_timeout: 30,
        avatar: {
          vendor: 'anam',
          enable: true,
          params: {
            api_key: config.anamKey, avatar_id: config.avatarId,
            agora_uid: String(room.avatarUid), agora_token: rtc.sign(room, 'avatar'),
            sample_rate: 24000, quality: 'high', video_encoding: 'H264',
          },
        },
        llm: {
          url: 'https://api.openai.com/v1/chat/completions',
          api_key: config.openAiKey,
          predefined_tools: ['_publish_message'],
          system_messages: [{
            role: 'system',
            content: systemPrompt + '\n\nCurrent user local date/time: ' + local +
              buildTodayAvailabilityContext(hour, minute) +
              '\nUse only remaining slots for today. Speak in natural language without Markdown. ' +
              'Do not ask for login credentials, phone numbers or medical record numbers. ' +
              'Never claim to have verified identity, accessed a medical record, booked a real appointment or sent reminders.',
          }],
          greeting_message: greeting,
          params: { model: 'gpt-4o', temperature: 0.7, max_tokens: 512 },
        },
        tts: {
          vendor: 'murf',
          params: {
            api_key: config.murfKey, base_url: 'wss://global.api.murf.ai/v1/speech/stream-input',
            voiceId: config.murfVoice, locale: 'en-IN', rate: 0, pitch: 0, model: 'FALCON', sample_rate: 24000,
          },
        },
        parameters: { data_channel: 'datastream', opt_out: true },
        advanced_features: { enable_tools: true, enable_rtm: false },
      },
    };
    const result = await request('/join', 'POST', payload);
    if (typeof result?.agent_id !== 'string' || !agentIdPattern.test(result.agent_id)) {
      throw new HttpError(502, 'The voice service is temporarily unavailable.');
    }
    return result.agent_id;
  }

  async function stopRoom(room) {
    room.closed = true;
    if (!room.agentId) return;
    if (!room.stopRequest) {
      room.stopRequest = request('/agents/' + room.agentId + '/leave', 'POST')
        .catch(error => { room.stopRequest = null; throw error; });
    }
    await room.stopRequest;
  }

  async function status(room) {
    const result = await request('/agents/' + room.agentId);
    return { status: agentStatuses.includes(result?.status) ? result.status : 'UNKNOWN' };
  }

  async function turns(room) {
    const result = await request('/agents/' + room.agentId + '/turns');
    return { turns: Array.isArray(result?.turns)
      ? result.turns.map(turn => turn?.turn_id).filter(Number.isSafeInteger).map(turn_id => ({ turn_id }))
      : [] };
  }

  return { start, stopRoom, status, turns };
}

module.exports = { createAgentService };
