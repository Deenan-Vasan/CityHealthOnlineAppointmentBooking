'use strict';

const { minute } = require('../config/reminders');

function reminderTimeline(revision, { offsets, standardWhatsApp }) {
  const { starts_at: starts, booked_at: booked } = revision;
  const joinAt = starts - offsets.join * minute;
  const voiceAt = starts - offsets.voice * minute;
  const kinds = [revision.follow_up ? 'followup' : 'reminder', 'voice', 'join'];
  const jobs = kinds.filter(kind => kind !== 'reminder' || standardWhatsApp).map(kind => {
    const offset = offsets[kind];
    const base = starts - offset * minute;
    const due = kind === 'join' ? Math.max(base, booked) : base;
    const expiry = kind === 'join' ? starts - 5 * minute :
      kind === 'voice' ? Math.min(base + 30 * minute, joinAt) : Math.min(base + 120 * minute, voiceAt);
    return { kind, channel: kind === 'voice' ? 'voice' : 'whatsapp', offset, due, expiry,
      missed: due >= expiry || (kind !== 'join' && base < booked) };
  });
  if (revision.action === 'booked') {
    const due = booked - offsets.confirmationCall * minute;
    const expiry = Math.min(due + 5 * minute, starts - 5 * minute);
    jobs.push({ kind: 'voice', channel: 'voice', confirmationCall: true, offset: offsets.confirmationCall,
      due, expiry, missed: due >= expiry });
  }
  return jobs;
}

function zoneName(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.length > 64 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(timeZone)) return null;
  try { return new Intl.DateTimeFormat('en-GB', { timeZone }).resolvedOptions().timeZone; }
  catch { return null; }
}

function callingWindow(time, zone, open, close, until = time + 26 * 60 * minute) {
  const format = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' });
  const allowed = moment => {
    const localHour = Number(format.format(moment));
    return localHour >= open && localHour < close;
  };
  if (time < until && allowed(time)) return time;
  for (let next = time - time % minute + minute; next < until; next += minute) {
    if (allowed(next)) return next;
  }
  return null;
}

module.exports = { reminderTimeline, callingWindow, zoneName };
