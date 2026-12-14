'use strict';

const { gunzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');

class SttError extends Error {
  constructor(code) {
    super('Agora speech-to-text request failed.');
    this.code = code;
  }
}

function createStt({ agora, config, rtc, transport = fetch, clock = Date.now }) {
  const base = agora.base + '/api/speech-to-text/v1/projects/' + encodeURIComponent(agora.appId);
  const authorization = 'Basic ' + Buffer.from(agora.customerId + ':' + agora.customerSecret).toString('base64');

  async function call(path, method = 'GET', body, cancellation, empty = false) {
    try {
      const timeout = AbortSignal.timeout(config.timeout);
      const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
      const response = await transport(base + path, {
        method, headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal,
      });
      if (!response.ok) throw new SttError(response.status);
      return empty || response.status === 204 ? {} : await response.json();
    } catch (error) {
      if (error instanceof SttError) throw error;
      throw new SttError(0);
    }
  }

  function start(room, task) {
    const now = clock();
    const token = rtc.sign({ channel: room.channel, scribeUid: task.publisher_uid, expiresAt: room.ends_at }, 'scribe', now);
    return call('/join', 'POST', {
      name: 'cityhealth-' + room.id,
      maxIdleTime: 30,
      languages: config.languages,
      rtcConfig: {
        channelName: room.channel,
        pubBotUid: String(task.publisher_uid),
        pubBotToken: token,
        subscribeAudioUids: [String(room.patient_uid), String(room.doctor_uid)],
        enableJsonProtocol: true,
      },
    });
  }

  const pathFor = id => '/agents/' + encodeURIComponent(id);
  const query = (id, signal) => call(pathFor(id), 'GET', undefined, signal);
  const stop = id => call(pathFor(id) + '/leave', 'POST', undefined, undefined, true);

  async function find(channel, since, signal) {
    const activeStates = ['0', '1', '2', '3', '5', '6'];
    const sets = await Promise.all(activeStates.map(async state => {
      const agents = [];
      let cursor = '';
      const seen = new Set();
      do {
        const params = new URLSearchParams({ channel, from_time: String(Math.floor(since / 1000) - 60), state, limit: '20' });
        if (cursor) params.set('cursor', cursor);
        const result = await call('/agents?' + params, 'GET', undefined, signal);
        if (!Array.isArray(result.data?.list)) throw new SttError(0);
        agents.push(...result.data.list);
        cursor = result.meta?.cursor;
        if (cursor && seen.has(cursor)) throw new SttError(0);
        seen.add(cursor);
      } while (cursor);
      return agents;
    }));
    return [...new Map(sets.flat().filter(agent => typeof agent.agent_id === 'string')
      .map(agent => [agent.agent_id, agent])).values()];
  }

  return { start, stop, query, find };
}

function readFinalSegments(encoded) {
  const zipped = Buffer.from(encoded, 'base64');
  if (zipped.toString('base64') !== encoded) throw new Error('Invalid transcription packet');
  const { transcript } = JSON.parse(gunzipSync(zipped, { maxOutputLength: 24000 }).toString('utf8'));
  if (!transcript || !Number.isSafeInteger(transcript.uid) || !Array.isArray(transcript.results) ||
      transcript.results.length > 30) throw new Error('Invalid transcription packet');
  const language = typeof transcript.language === 'string' && /^[a-zA-Z0-9-]{2,24}$/.test(transcript.language) ?
    transcript.language : null;
  const sentence = Number.isSafeInteger(transcript.sentenceId) ? transcript.sentenceId : null;
  const segments = transcript.results.filter(item => item?.isFinal === true).map(item => {
    const { text, offset, duration } = item;
    if (typeof text !== 'string' || !text.trim() || text.length > 2000 ||
        !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isSafeInteger(duration) || duration < 0 || duration > 120000 ||
        !Number.isSafeInteger(offset + duration)) throw new Error('Invalid transcription segment');
    const providerSegment = sentence === null ? null : String(sentence) + ':' + offset;
    const key = createHash('sha256').update(providerSegment || String(offset) + ':' + text).digest('hex');
    return { text, startMs: offset, endMs: offset + duration, providerSegment, key, language };
  });
  return { uid: transcript.uid, segments };
}

module.exports = { createStt, readFinalSegments };
