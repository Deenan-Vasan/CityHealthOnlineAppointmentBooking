'use strict';

const { randomBytes, randomInt } = require('node:crypto');
const { RtcTokenBuilder, RtcRole } = require('agora-token');
const { HttpError } = require('../middleware/security');

function canAccessAppointment(user, appointment) {
  return typeof user?.id === 'string' && user.id.length > 0 && appointment?.status === 'scheduled' &&
    ((user?.role === 'patient' && user.id === appointment.patientId) ||
     (user?.role === 'doctor' && user.id === appointment.doctorId));
}

function allocateIdentities(avatarUid) {
  const occupied = new Set([avatarUid]);
  function uid() {
    let value;
    do { value = randomInt(1, 0xffffffff + 1); } while (occupied.has(value));
    occupied.add(value);
    return value;
  }
  return { participantUid: uid(), doctorUid: uid(), agentUid: uid(), avatarUid };
}

function createRtcService(config, clock = Date.now) {
  function requireEnabled() {
    if (!config.rtcEnabled) throw new HttpError(503, 'Live voice is unavailable.');
  }

  function reserveRoom(session, flow) {
    requireEnabled();
    return {
      ...allocateIdentities(config.avatarUid),
      id: randomBytes(16).toString('hex'),
      channel: 'cityhealth-' + randomBytes(16).toString('hex'), flow,
      expiresAt: Math.min(session.expiresAt, clock() + 60 * 60 * 1000),
    };
  }

  function sign(room, participant, issuedAt = clock()) {
    requireEnabled();
    const uid = {
      patient: room.participantUid, doctor: room.doctorUid,
      agent: room.agentUid, avatar: room.avatarUid, scribe: room.scribeUid,
    }[participant];
    const service = ['agent', 'avatar', 'scribe'].includes(participant);
    const seconds = Math.min(service ? 3600 : 600, Math.floor((room.expiresAt - issuedAt) / 1000));
    if (!Number.isInteger(uid) || uid < 1 || uid > 0xffffffff || seconds < 1 ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(room.channel)) {
      throw new HttpError(403, 'RTC access is unavailable.');
    }
    return RtcTokenBuilder.buildTokenWithUid(config.appId, config.certificate, room.channel, uid,
      RtcRole.PUBLISHER, seconds, seconds);
  }

  return { reserveRoom, sign };
}

module.exports = { createRtcService, canAccessAppointment, allocateIdentities };
