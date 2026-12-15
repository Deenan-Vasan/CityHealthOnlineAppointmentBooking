'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { bookingTimeZone, localClock, bookingSchedule } = require('../backend/services/booking-time');

test('booking time uses IANA aliases and the local calendar across midnight', () => {
  const utc = Date.parse('2026-12-15T21:30:00Z');
  const expected = { localDate: '2026-12-16', weekday: 'Wednesday', localTime: '3:00 AM',
    utcOffset: '+05:30', period: 'morning' };
  for (const zone of ['Asia/Calcutta', 'Asia/Kolkata']) {
    assert.deepEqual(localClock(bookingTimeZone(zone))(utc), expected);
  }
  assert.deepEqual(localClock('America/Los_Angeles')(utc), {
    localDate: '2026-12-15', weekday: 'Tuesday', localTime: '1:30 PM', utcOffset: '-08:00', period: 'afternoon',
  });
  assert.throws(() => bookingTimeZone('+05:30'), /Invalid time zone/);
  assert.throws(() => bookingTimeZone('City/Unknown'), /Invalid time zone/);
});

test('local periods start at midnight, noon and 17:00', () => {
  const format = localClock('Asia/Kolkata');
  for (const [utc, period] of [
    ['2026-12-15T18:30:00Z', 'morning'], ['2026-12-16T06:29:00Z', 'morning'],
    ['2026-12-16T06:30:00Z', 'afternoon'], ['2026-12-16T11:29:00Z', 'afternoon'],
    ['2026-12-16T11:30:00Z', 'evening'], ['2026-12-16T18:29:00Z', 'evening'],
  ]) assert.equal(format(Date.parse(utc)).period, period);
});

test('DST skips a spring hour and distinguishes the repeated autumn hour by offset', () => {
  const local = localClock('America/New_York');
  const time = value => local(Date.parse(value)).localTime;
  const offset = value => local(Date.parse(value)).utcOffset;
  assert.equal(time('2026-03-08T06:30:00Z'), '1:30 AM');
  assert.equal(time('2026-03-08T07:00:00Z'), '3:00 AM');
  assert.equal(time('2026-11-01T05:30:00Z'), '1:30 AM');
  assert.equal(time('2026-11-01T06:30:00Z'), '1:30 AM');
  assert.equal(offset('2026-11-01T05:30:00Z'), '-04:00');
  assert.equal(offset('2026-11-01T06:30:00Z'), '-05:00');
});

test('booking directory preserves slot IDs throughout the 14 local calendar days', () => {
  const now = Date.parse('2026-12-15T19:00:00Z');
  const slots = ['2026-12-16T08:30:00Z', '2026-12-29T18:29:00Z', '2026-12-29T18:30:00Z']
    .map((iso, i) => ({ id: 'slot-' + i, startsAt: Date.parse(iso) }));
  const appointments = { doctors: () => [{ id: 'doctor', name: 'Doctor', specialty: 'General' }],
    available: (_id, _from, _to, _limit, patientId) => {
      assert.equal(patientId, 'patient');
      return slots;
    } };
  const schedule = bookingSchedule(appointments, 'patient', 'Asia/Calcutta', now, 3);
  assert.equal(schedule.current.localDate, '2026-12-16');
  assert.equal(schedule.tomorrow, '2026-12-17');
  assert.equal(schedule.lastDate, '2026-12-29');
  assert.equal(schedule.version, 3);
  assert.deepEqual(schedule.doctors[0].slots.map(x => [x.id, x.localDate, x.localTime, x.starts_at]), [
    ['slot-0', '2026-12-16', '2:00 PM', '2026-12-16T08:30:00.000Z'],
    ['slot-1', '2026-12-29', '11:59 PM', '2026-12-29T18:29:00.000Z'],
  ]);
});
