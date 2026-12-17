'use strict';

window.CityHealthSchedule = (() => {
  const get = id => document.getElementById(id);
  const panel = get('reminderSchedule');
  const cards = get('reminderScheduleCards');
  const zone = get('reminderTimeZone');
  const notice = get('reminderScheduleStatus');
  const auth = window.CityHealthAuth;
  const kinds = { confirmationCall: 'AI confirmation call', reminder: 'Appointment WhatsApp reminder',
    voice: 'AI reminder call', join: 'Consultation join reminder', followup: 'Follow-up WhatsApp reminder' };
  const states = { pending: 'Scheduled', leased: 'Preparing', queued: 'Queued', dry_run: 'Dry run', suppressed: 'Skipped',
    expired: 'Missed', obsolete: 'Replaced', failed: 'Failed', unknown: 'Unconfirmed', accepted: 'Accepted by provider',
    sent: 'Sent', delivered: 'Delivered', read: 'Read', sending: 'Sending', starting: 'Starting', initiated: 'Dialing',
    ringing: 'Ringing', answered: 'Answered', agent_active: 'Assistant connected', completed: 'Completed', busy: 'Busy',
    no_answer: 'No answer', stopping: 'Ending', cancelled: 'Cancelled', superseded: 'Replaced', skipped: 'Skipped' };
  let patient = false;
  let revision = 0;
  let saved;
  const request = (path = '', body) => auth.request('/patients/me/reminders' + path, body);

  function node(tag, value) {
    const element = document.createElement(tag);
    element.textContent = value;
    return element;
  }

  function action(value, run) {
    const button = node('button', value);
    button.className = 'btn btn-outline';
    button.type = 'button';
    button.addEventListener('click', run);
    return button;
  }

  function render(profile) {
    saved = profile;
    zone.replaceChildren(...[...new Set([profile.timeZone, ...profile.timeZones])].map(timeZone => new Option(timeZone, timeZone)));
    zone.value = profile.timeZone;
    cards.replaceChildren();
    if (!profile.appointments.length) {
      cards.append(node('p', 'No upcoming appointments.'));
      return;
    }
    for (const appointment of profile.appointments) {
      const item = document.createElement('article');
      item.className = 'site-card reminder-summary';
      item.append(node('h3', appointment.doctor), node('p', CityHealthTime.format(appointment.startsAt) +
        (appointment.followUp ? ' · Follow-up' : ' · Online consultation')));
      if (appointment.attendanceAt) item.append(node('p', 'Attendance confirmed'));
      else item.append(action('Confirm attendance', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await auth.request('/appointments/' + encodeURIComponent(appointment.bookingId) + '/attendance', {});
          await refresh();
        } catch {
          if (patient) notice.textContent = 'Attendance could not be confirmed. Refresh and check the appointment.';
        } finally { button.disabled = false; }
      }));
      if (profile.enabled && appointment.reminders.length) {
        const list = document.createElement('ul');
        for (const entry of appointment.reminders) {
          const when = entry.status === 'pending' ? entry.nextAt : entry.dueAt;
          list.append(node('li', kinds[entry.kind] + ' · ' + CityHealthTime.format(when) + ' · ' +
            (states[entry.status === 'obsolete' ? entry.status : entry.delivery || entry.status] || 'Status unavailable')));
        }
        item.append(list);
      }
      cards.append(item);
    }
  }

  async function refresh() {
    if (!patient) return;
    const id = ++revision;
    try {
      const profile = await request();
      if (patient && id === revision) {
        render(profile);
        notice.textContent = !profile.enabled ? 'Automatic reminders are paused or unavailable.' :
          profile.dryRun ? 'The scheduler is in dry-run mode.' : '';
      }
    } catch {
      if (patient && id === revision) notice.textContent = 'The reminder schedule could not load.';
    }
  }

  function show(visible) {
    patient = visible;
    panel.hidden = !visible;
    if (visible) refresh();
    else {
      revision++;
      saved = null;
      cards.replaceChildren();
      zone.replaceChildren();
      notice.textContent = '';
    }
  }

  get('reminderTimeZoneForm').onsubmit = async event => {
    event.preventDefault();
    if (!patient || !saved) return;
    try {
      await request('/time-zone', { timeZone: zone.value });
      await refresh();
      if (patient) notice.textContent = 'Calling time zone saved.';
    } catch {
      if (patient) notice.textContent = 'Calling time zone could not be saved.';
    }
  };
  get('reminderScheduleRefresh').onclick = refresh;
  window.addEventListener('cityhealth-appointments-changed', refresh);
  window.addEventListener('cityhealth-time-zone', () => { if (patient && saved) render(saved); });
  window.addEventListener('pagehide', () => show(false));

  if (location.pathname === '/admin/reminders') {
    const admin = get('reminderAdmin');
    const stats = get('reminderAdminStats');
    const feedback = get('reminderAdminStatus');
    const operator = get('reminderPause');
    const reconcile = get('reminderReconcile');
    const preview = get('reminderPreview');
    const adminRequest = (suffix = '', body) => auth.request('/admin/reminders' + suffix, body);
    let overview;
    let busy = false;
    get('mainContent').hidden = true;
    get('dashboardContent').hidden = true;
    document.querySelector('.site-skip').href = '#reminderAdmin';
    admin.hidden = false;
    document.title = 'Reminder scheduler | CityHealth';

    function display(data) {
      overview = data;
      operator.textContent = data.paused ? 'Resume scheduler' : 'Pause scheduler';
      operator.disabled = !data.available;
      reconcile.disabled = !data.enabled;
      const labels = { reminder: 'Appointment reminder', followup: 'Follow-up reminder', voice: 'AI voice reminder', join: 'Join reminder' };
      stats.replaceChildren();
      for (const [key, value] of [
        ['Mode', data.enabled ? (data.dryRun ? 'Dry run' : 'Enabled') : 'Paused or disabled'],
        ['Worker', data.worker.healthy ? 'Healthy' : 'Awaiting heartbeat'],
        ['Last cycle', data.worker.lastRunAt ? CityHealthTime.format(data.worker.lastRunAt) : 'None'],
        ['Pending', data.counts.pending], ['Failed', data.counts.failed], ['Suppressed or expired', data.counts.suppressed], ['Simulated', data.counts.dryRun],
        ...Object.entries(data.policy.offsets).map(([kind, offset]) => kind === 'confirmationCall' ?
          ['AI confirmation call', '1 minute after booking'] :
          [labels[kind], kind === 'reminder' && !data.policy.standardWhatsApp ? 'Disabled' : offset + ' minutes before appointment']),
      ]) stats.append(node('dt', key), node('dd', String(value)));
    }

    async function interact(suffix = '', body) {
      if (busy) return;
      busy = true;
      try {
        const result = await adminRequest(suffix, body);
        if (suffix === '/preview') {
          const labels = { eligible: 'Eligible', quiet_hours: 'Quiet hours', attendance_confirmed: 'Attendance confirmed',
            provider_disabled: 'Provider disabled', voice_ineligible: 'Voice ineligible', verified_consent_required: 'Verified consent required',
            template_unavailable: 'Template unavailable', window_expired: 'Expired', appointment_changed: 'Appointment changed' };
          const parts = Object.entries(result.counts).map(([key, value]) => (labels[key] || 'Other') + ' ' + value);
          feedback.textContent = 'Dry-run preview · ' + (parts.join(' · ') || 'No due reminders');
        } else {
          display(result);
          feedback.textContent = suffix === '/reconcile' ? result.processed + ' jobs examined.' :
            suffix === '/pause' ? (result.paused ? 'Scheduler paused.' : 'Scheduler resumed.') : '';
        }
      } catch {
        feedback.textContent = 'The scheduler request could not be completed.';
      } finally { busy = false; }
    }

    operator.onclick = () => { if (overview) interact('/pause', { paused: !overview.paused }); };
    reconcile.onclick = () => interact('/reconcile', {});
    preview.onclick = () => interact('/preview', {});
    get('reminderAdminRefresh').onclick = () => interact();
    interact();
  }

  return { show };
})();
