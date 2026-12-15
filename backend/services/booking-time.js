'use strict';

const { HttpError } = require('../middleware/security');
const day = 86400000;
const bookingDays = 14;

function bookingTimeZone(value) {
  if (typeof value === 'string' && /^[A-Za-z0-9_+/-]{1,80}$/.test(value) && !/^[+-]/.test(value)) {
    try { return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone; } catch {}
  }
  throw new HttpError(400, 'Invalid time zone.');
}

function localClock(timeZone) {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  });
  return timestamp => {
    const fields = Object.fromEntries(format.formatToParts(timestamp).map(part => [part.type, part.value]));
    const hour = Number(fields.hour);
    return {
      localDate: fields.year + '-' + fields.month + '-' + fields.day,
      weekday: fields.weekday,
      localTime: (hour % 12 || 12) + ':' + fields.minute + (hour < 12 ? ' AM' : ' PM'),
      utcOffset: fields.timeZoneName.slice(3) || '+00:00',
      period: hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening',
    };
  };
}

function bookingSchedule(appointments, patientId, timeZone, now, version) {
  const local = localClock(timeZone);
  const current = local(now);
  const anchor = Date.parse(current.localDate + 'T00:00:00Z');
  const dateAt = offset => new Date(anchor + offset * day).toISOString().slice(0, 10);
  const end = dateAt(bookingDays);
  const doctors = appointments.doctors(null).slice(0, 24).map(({ id, name, specialty }) => {
    const slots = appointments.available(id, now, anchor + (bookingDays + 1) * day, 2000, patientId)
      .map(slot => ({ ...slot, starts_at: new Date(slot.startsAt).toISOString(), ...local(slot.startsAt) }))
      .filter(slot => slot.localDate >= current.localDate && slot.localDate < end);
    return { id, name, specialty, slots };
  });
  return { timeZone, version, current, tomorrow: dateAt(1), lastDate: dateAt(bookingDays - 1), doctors };
}

module.exports = { bookingTimeZone, localClock, bookingSchedule };
