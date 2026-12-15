'use strict';

window.CityHealthTime = (() => {
  const storageKey = 'cityhealth-time-zone';
  const dayLength = 86400000;
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

  function valid(zone) {
    if (typeof zone !== 'string' || !/^[A-Za-z0-9_+/-]{1,80}$/.test(zone) || /^[+-]/.test(zone)) return false;
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; }
    catch { return false; }
  }

  let zone = browserZone;
  try {
    const saved = window.localStorage.getItem(storageKey);
    if (valid(saved)) zone = saved;
  } catch {}

  function displayZone() { return zone; }

  function setZone(value) {
    if (!valid(value) || value === zone) return;
    zone = value;
    try { window.localStorage.setItem(storageKey, zone); } catch {}
    window.dispatchEvent(new Event('cityhealth-time-zone'));
  }

  function localDay(time, timeZone = zone) {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', calendar: 'gregory', numberingSystem: 'latn',
    }).formatToParts(time);
    const part = type => parts.find(item => item.type === type).value;
    return [part('year').padStart(4, '0'), part('month'), part('day')].join('-');
  }

  // Query UTC days around the selected local date, then filter by the actual local
  // calendar date. Handles fractional offsets and daylight-saving transitions.
  function windowFor(date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const anchor = Date.parse(date + 'T00:00:00Z');
    if (!Number.isFinite(anchor) || new Date(anchor).toISOString().slice(0, 10) !== date) return null;
    const iso = ms => new Date(ms).toISOString().slice(0, 10);
    return new URLSearchParams({ from: iso(anchor - dayLength), to: iso(anchor + 2 * dayLength) });
  }

  function format(time, timeOnly = false) {
    const dateFields = timeOnly ? {} : { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' };
    return new Intl.DateTimeFormat(undefined, {
      ...dateFields, hour: 'numeric', minute: '2-digit', timeZone: zone, timeZoneName: 'shortOffset',
    }).format(time);
  }

  function fillSelect(select) {
    const supported = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') :
      ['America/New_York', 'America/Los_Angeles', 'Europe/London', 'Asia/Kolkata', 'Asia/Singapore', 'Australia/Sydney'];
    const choices = [...new Set([browserZone, zone, 'UTC', ...supported])];
    select.replaceChildren(...choices.map(value => new Option(value.replaceAll('_', ' '), value)));
    select.value = zone;
  }

  return { displayZone, setZone, localDay, windowFor, format, fillSelect };
})();
