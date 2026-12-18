'use strict';

const { phonePattern } = require('../config/whatsapp');

const lifecycle = Object.freeze({
  call_initiated: 'initiated', call_ringing: 'ringing', call_answered: 'answered',
  agora_bridge_start: 'agent_active', agora_bridge_end: 'stopping', call_hangup: 'completed',
});
const channelPattern = /^cityhealth-reminder-[a-f0-9]{32}$/;
const callIdPattern = /^[A-Za-z0-9_-]{1,128}$/;

function validDemoEvent(body) {
  if (!body || !Object.hasOwn(lifecycle, body.event) || body.direction !== 'outbound' || body.rebridge ||
      typeof body.appid !== 'string' || !/^[a-f0-9]{32}$/i.test(body.appid) ||
      !Number.isSafeInteger(body.timestamp) || body.timestamp <= 0 ||
      typeof body.from !== 'string' || !phonePattern.test(body.from) ||
      typeof body.to !== 'string' || !phonePattern.test(body.to)) return false;
  const hasChannel = typeof body.channel === 'string' && channelPattern.test(body.channel);
  const hasId = typeof body.callid === 'string' && callIdPattern.test(body.callid);
  const hasUid = typeof body.uid === 'string' && /^[1-9]\d{0,9}$/.test(body.uid) && Number(body.uid) <= 0x7fffffff;
  if ((body.channel && !hasChannel) || (body.callid && !hasId) || (body.uid && !hasUid) || (!hasChannel && !hasId)) return false;
  return body.event !== 'agora_bridge_start' || (hasChannel && hasId && hasUid);
}

module.exports = { lifecycle, validDemoEvent };
