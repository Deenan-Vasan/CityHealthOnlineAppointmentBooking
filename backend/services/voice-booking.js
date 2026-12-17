'use strict';

const { randomUUID } = require('node:crypto');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { HttpError } = require('../middleware/security');
const { notificationAnnouncement } = require('./booking-notifications');
const { localClock } = require('./booking-time');

const reviewMs = 120000;

function createVoiceBooking({ appointments, prepareConsultation, agent, notifications, clock }) {
  function unavailable() {
    return new HttpError(409, 'The appointment review is no longer current. Choose the appointment again.');
  }

  function describe(value, zone) {
    const { localTime, utcOffset } = localClock(zone)(value.startsAt);
    const date = new Intl.DateTimeFormat('en-GB', { timeZone: zone, dateStyle: 'full' }).format(value.startsAt);
    const time = localTime.replace(':00 ', ' ');
    return `${value.doctorName}, ${value.specialty}, for an online consultation on ${date} at ${time}, ` +
      `${zone.replaceAll('_', ' ')} time, UTC ${utcOffset}`;
  }

  async function review(room, user, selection) {
    if (room.reviewing || room.completedProposalId) throw unavailable();
    room.proposal = null;
    const { doctor_id, slot_id } = agent.bookingSelection(room, selection.doctorId, selection.slotId, selection.startsAt, user.id);
    const slot = appointments.reviewSlot(doctor_id, slot_id, user.id);
    const doctor = appointments.doctor(doctor_id);
    let notificationReadiness;
    try { notificationReadiness = notifications.readiness(user.id); }
    catch { notificationReadiness = { setupIncomplete: true }; }
    const proposal = {
      id: randomUUID(), doctorId: doctor_id, slotId: slot_id, startsAt: slot.startsAt,
      doctorName: doctor.name, specialty: doctor.specialty, timeZone: room.timeZone,
      availabilityVersion: room.schedule.version, expiresAt: Math.min(room.expiresAt, clock() + reviewMs),
      notificationReadiness, ready: false,
    };
    room.proposal = proposal;
    room.reviewing = true;
    try {
      await agent.setBookingReview(room, proposal.id);
      if (room.closed || room.proposal !== proposal) throw unavailable();
      await agent.speak(room, 'Please review this appointment with ' + describe(proposal, proposal.timeZone) +
        '. To book it, say: Confirm this appointment.');
      if (room.closed || room.proposal !== proposal || clock() >= proposal.expiresAt) throw unavailable();
      proposal.ready = true;
      return proposal;
    } catch (error) {
      if (room.proposal === proposal) room.proposal = null;
      throw error;
    } finally {
      room.reviewing = false;
    }
  }

  async function announce(room, text) {
    try {
      if (room.closed) return false;
      await agent.speak(room, text);
      return true;
    } catch { return false; }
  }

  async function confirm(room, user, proposalId, method) {
    const previous = appointments.voiceBooking(user, proposalId);
    if (previous) return { ...result(previous), announced: false,
      announcementPending: room.completedProposalId === proposalId && room.bookingAnnounced === undefined };
    const proposal = room.proposal;
    if (room.completedProposalId || !proposal?.ready || proposal.id !== proposalId || clock() >= proposal.expiresAt ||
        proposal.timeZone !== room.timeZone || proposal.availabilityVersion !== room.schedule.version) throw unavailable();
    room.proposal = null;
    let appointment;
    try {
      appointment = appointments.reserve(user, proposal.slotId, prepareConsultation, null, { ...proposal, method });
    } catch (error) {
      appointment = appointments.voiceBooking(user, proposalId);
      if (!appointment) {
        // Refresh alternatives for the next turn when the proposed slot was taken.
        if (error.status === 409 && !room.closed) {
          room.updatingTime = true;
          try { await agent.updateBookingTime(room, user.id, room.timeZone); }
          catch { await agent.stopRoom(room).catch(() => {}); }
          finally { room.updatingTime = false; }
        }
        await announce(room, error.status === 409 ?
          'That time is no longer available. You can ask me for another appointment time.' :
          'I could not confirm the appointment. Please check your appointments before trying again.');
        throw error;
      }
    }
    room.completedProposalId = proposalId;
    const booking = result(appointment, true);
    const text = 'Your appointment is confirmed with ' + describe(appointment, proposal.timeZone) +
      '. Your booking ID is ' + appointment.id.replace('-', ' ').split('').join(' ') + '. ' +
      notificationAnnouncement(booking.notifications, appointment.startsAt);
    room.bookingAnnouncement = nextTurn().then(async () => {
      room.bookingAnnounced = await announce(room, text);
      return room.bookingAnnounced;
    });
    return { ...booking, announced: false, announcementPending: true };
  }

  function result(appointment, plan = false) {
    let state = null;
    try { state = notifications.status(appointment, plan); }
    catch { /* The committed reservation remains available while notification status recovers. */ }
    return { appointment, notifications: state };
  }

  return { review, confirm, result };
}

module.exports = { createVoiceBooking };
