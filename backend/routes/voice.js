'use strict';

const { Router } = require('express');
const { HttpError, asyncRoute, requireRole, validateBody, rateLimit } = require('../middleware/security');
const { bookingTimeZone } = require('../services/booking-time');
const { accountId } = require('../config');
const { createVoiceBooking } = require('../services/voice-booking');

function voiceRoutes({ rtc, agent, appointments, notifications, prepareConsultation, clock, appId, voiceEnabled }) {
  const router = Router();
  const patient = requireRole('patient');
  const voiceLimit = rateLimit(30, 60 * 1000, req => req.session.user.id);
  const roomIdPattern = /^[a-f0-9]{32}$/;
  const proposalPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  const voiceBooking = createVoiceBooking({ appointments, prepareConsultation, agent, notifications, clock });
  const flows = ['widget', 'booking'];

  function checkedProposalId(id) {
    if (typeof id !== 'string' || !proposalPattern.test(id)) throw new HttpError(400, 'Invalid appointment review.');
    return id;
  }

  function getRoom(session, id, allowClosed = false) {
    if (typeof id !== 'string' || !roomIdPattern.test(id)) throw new HttpError(400, 'Invalid voice session.');
    const room = session.rooms.get(id);
    if (!room || room.expiresAt <= clock() || (room.closed && !allowClosed)) {
      throw new HttpError(404, 'Voice session not found.');
    }
    return room;
  }

  router.post('/token', patient, voiceLimit, (req, res) => {
    const { flow, roomId } = validateBody(req, ['flow', 'roomId']);
    if (!voiceEnabled) throw new HttpError(503, 'Live voice is unavailable.');
    if ((flow === undefined) === (roomId === undefined)) throw new HttpError(400, 'Invalid voice session request.');
    let room;
    if (roomId !== undefined) {
      room = getRoom(req.session, roomId);
    } else {
      if (!flows.includes(flow)) throw new HttpError(400, 'Unknown voice flow.');
      if (agent.busy(req.session.user.id)) throw new HttpError(409, 'A voice session is still open or being cleaned up.');
      for (const [id, current] of req.session.rooms) {
        if (current.expiresAt <= clock()) req.session.rooms.delete(id);
        else if (!current.closed) throw new HttpError(409, 'This voice session is already open.');
      }
      room = rtc.reserveRoom(req.session, flow);
    }
    const token = rtc.sign(room, 'patient');
    req.session.rooms.set(room.id, room);
    res.json({
      token, appId, roomId: room.id, channel: room.channel, uid: room.participantUid,
      agentUid: room.agentUid, avatarUid: room.avatarUid,
    });
  });

  router.post('/agent/start', patient, voiceLimit, asyncRoute(async (req, res) => {
    const { roomId, timeZone = 'UTC' } = validateBody(req, ['roomId', 'timeZone']);
    const room = getRoom(req.session, roomId);
    if (room.agentId || room.starting) throw new HttpError(409, 'This voice session already has an agent.');
    if (agent.busy(req.session.user.id)) throw new HttpError(409, 'A voice session is still open or being cleaned up.');
    room.timeZone = bookingTimeZone(timeZone);
    room.starting = true;
    res.once('close', () => {
      if (!res.writableFinished) agent.stopRoom(room).catch(() => {});
    });
    try {
      await agent.start(room, req.session.user.id);
      if (room.closed || req.session.revoked || room.expiresAt <= clock()) {
        throw new HttpError(409, 'This voice session has ended.');
      }
      res.status(201).json({ agent_id: room.agentId, ...(room.flow === 'booking' && {
        timeZone: room.timeZone, availabilityVersion: room.schedule.version, localDate: room.schedule.current.localDate,
      }) });
    } catch (error) {
      room.closed = true;
      throw error;
    } finally {
      room.starting = false;
      if (room.closed) {
        req.session.rooms.delete(room.id);
        const stopped = agent.stopRoom(room).catch(() => {});
        if (!room.reconcileUntil) await stopped;
      }
    }
  }));

  function bookingRoom(session, id) {
    const room = getRoom(session, id);
    if (room.flow !== 'booking' || room.starting || !room.agentId || !room.schedule) {
      throw new HttpError(409, 'The booking session is still connecting.');
    }
    if (room.updatingTime) throw new HttpError(409, 'The booking time zone is being updated.');
    return room;
  }

  router.post('/agent/booking-time', patient, voiceLimit, asyncRoute(async (req, res) => {
    const { roomId, timeZone } = validateBody(req, ['roomId', 'timeZone']);
    const room = bookingRoom(req.session, roomId);
    const zone = bookingTimeZone(timeZone);
    room.proposal = null;
    room.updatingTime = true;
    try {
      await room.reviewOperation?.catch(() => {});
      if (room.closed) throw new HttpError(409, 'This voice session has ended.');
      const availabilityVersion = await agent.updateBookingTime(room, req.session.user.id, zone);
      if (room.closed) throw new HttpError(409, 'This voice session has ended.');
      res.json({ timeZone: zone, availabilityVersion, localDate: room.schedule.current.localDate });
    } catch (error) {
      // A lost upstream response may leave the remote prompt on either version.
      await agent.stopRoom(room).catch(() => {});
      req.session.rooms.delete(room.id);
      throw error;
    } finally {
      room.updatingTime = false;
    }
  }));

  router.get('/agent/booking-slots', patient, rateLimit(90, 60000, req => req.session.user.id), (req, res) => {
    const { roomId, doctorId, date } = req.query;
    if (typeof doctorId !== 'string' || !accountId.test(doctorId) || typeof date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Invalid booking availability request.');
    const room = bookingRoom(req.session, roomId);
    res.json({
      slots: agent.bookingSlots(room, doctorId, date, req.session.user.id),
      timeZone: room.timeZone, availabilityVersion: room.schedule.version,
    });
  });

  router.post('/agent/booking-selection', patient, voiceLimit, (req, res) => {
    const { roomId, doctorId, slotId, startsAt, availabilityVersion } = validateBody(req,
      ['roomId', 'doctorId', 'slotId', 'startsAt', 'availabilityVersion']);
    const room = bookingRoom(req.session, roomId);
    if (availabilityVersion !== room.schedule.version) throw new HttpError(409, 'The booking time zone has changed.');
    res.json(agent.bookingSelection(room, doctorId, slotId, startsAt, req.session.user.id));
  });

  router.post('/agent/booking-review', patient, voiceLimit, asyncRoute(async (req, res) => {
    const { roomId, doctorId, slotId, startsAt, availabilityVersion } = validateBody(req,
      ['roomId', 'doctorId', 'slotId', 'startsAt', 'availabilityVersion']);
    const room = bookingRoom(req.session, roomId);
    if (availabilityVersion !== room.schedule.version || room.reviewOperation) {
      throw new HttpError(409, 'The appointment availability has changed. Choose a current time.');
    }
    const review = voiceBooking.review(room, req.session.user, { doctorId, slotId, startsAt });
    room.reviewOperation = review;
    try { res.status(201).json({ proposal: await review }); }
    finally { room.reviewOperation = null; }
  }));

  router.post('/agent/booking-decline', patient, voiceLimit, (req, res) => {
    const { roomId, proposalId } = validateBody(req, ['roomId', 'proposalId']);
    const room = bookingRoom(req.session, roomId);
    if (room.proposal?.id === checkedProposalId(proposalId)) room.proposal = null;
    res.json({ success: true });
  });

  router.post('/agent/booking-confirm', patient, voiceLimit, asyncRoute(async (req, res) => {
    const { roomId, proposalId, method, command } = validateBody(req, ['roomId', 'proposalId', 'method', 'command']);
    const room = bookingRoom(req.session, roomId);
    if (!((method === 'voice' && command === 'confirm this appointment') ||
          (method === 'button' && command === undefined))) {
      throw new HttpError(400, 'Explicit appointment confirmation is required.');
    }
    try {
      res.json(await voiceBooking.confirm(room, req.session.user, checkedProposalId(proposalId), method));
    } catch (error) {
      if (error.status !== 409) throw error;
      res.status(409).json({ error: error.message, timeZone: room.timeZone,
        availabilityVersion: room.schedule.version, localDate: room.schedule.current.localDate });
    }
  }));

  router.get('/agent/booking-result/:proposalId', patient, voiceLimit, (req, res) => {
    const appointment = appointments.voiceBooking(req.session.user, checkedProposalId(req.params.proposalId));
    if (!appointment) throw new HttpError(404, 'No reservation was found for this review.');
    res.json(voiceBooking.result(appointment));
  });

  router.post('/agent/booking-reconcile', patient, voiceLimit, (req, res) => {
    const { roomId, proposalId } = validateBody(req, ['roomId', 'proposalId']);
    if (typeof roomId !== 'string' || !roomIdPattern.test(roomId)) throw new HttpError(400, 'Invalid voice session.');
    const id = checkedProposalId(proposalId);
    const appointment = appointments.voiceBooking(req.session.user, id);
    // Confirmation commits or rolls back synchronously before any upstream speech.
    // Once read here, fence a late confirmation of an uncommitted proposal.
    const room = req.session.rooms.get(roomId);
    if (!appointment && room?.proposal?.id === id) room.proposal = null;
    const sameRoom = room?.completedProposalId === id;
    res.json(appointment ? { ...voiceBooking.result(appointment), announced: Boolean(sameRoom && room.bookingAnnounced),
      announcementPending: Boolean(sameRoom && room.bookingAnnouncement && room.bookingAnnounced === undefined) } : { appointment: null });
  });

  router.post('/agent/stop', patient, voiceLimit, asyncRoute(async (req, res) => {
    const { roomId } = validateBody(req, ['roomId']);
    const room = getRoom(req.session, roomId, true);
    try { await agent.stopRoom(room); }
    finally { if (!room.starting) req.session.rooms.delete(room.id); }
    res.json({ success: true });
  }));

  function ownedAgent(req) {
    const room = [...req.session.rooms.values()].find(candidate => candidate.agentId === req.params.agentId);
    if (!room) throw new HttpError(404, 'Voice session not found.');
    return getRoom(req.session, room.id);
  }
  router.get('/agent/status/:agentId', patient, voiceLimit, asyncRoute(async (req, res) =>
    res.json(await agent.status(ownedAgent(req)))));
  router.get('/agent/turns/:agentId', patient, voiceLimit, asyncRoute(async (req, res) =>
    res.json(await agent.turns(ownedAgent(req)))));

  return router;
}

module.exports = { voiceRoutes };
