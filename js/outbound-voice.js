'use strict';

window.CityHealthReminder = (() => {
  const get = id => document.getElementById(id);
  const panel = get('voiceReminderPanel');
  const adminPanel = get('voiceReminderAdmin');
  const form = get('voiceReminderConsent');
  const identity = get('voiceReminderIdentity');
  const list = get('voiceReminderHistory');
  const languages = get('voiceReminderLanguage');
  const status = get('voiceReminderStatus');
  const feedback = get('voiceReminderFeedback');
  const revoke = get('voiceReminderRevoke');
  const auth = window.CityHealthAuth;
  let visible = false;
  let current;
  let revision = 0;

  const states = { queued: 'Queued', starting: 'Starting assistant', initiated: 'Dialing', ringing: 'Ringing', answered: 'Answered',
    agent_active: 'Assistant connected', stopping: 'Ending call', completed: 'Completed', no_answer: 'No answer',
    busy: 'Busy', failed: 'Failed', cancelled: 'Cancelled', unknown: 'Outcome unknown', dry_run: 'Dry run · no call placed' };
  const outcomes = { confirmed: 'Attendance confirmed', requested_reschedule: 'Reschedule requested',
    requested_cancellation: 'Cancellation requested', no_answer: 'No answer', busy: 'Busy', rejected: 'Call declined',
    voicemail: 'Voicemail', wrong_recipient: 'Wrong recipient', opted_out: 'Opted out', provider_failure: 'Provider failure', unknown: 'Unknown outcome' };
  const request = (path = '', body) => auth.request('/patients/me/voice-reminders' + path, body);

  function message(container, value) {
    const p = document.createElement('li');
    p.textContent = value;
    container.append(p);
    return p;
  }

  function render(data) {
    if (!visible) return;
    current = data;
    status.textContent = !data.enabled ? 'AI appointment calls are unavailable.' : data.optedIn ?
      'AI appointment calls enabled · ' + data.verifiedNumber : 'AI appointment calls are off.';
    if (data.enabled && data.dryRun) status.textContent += ' Dry-run mode.';
    identity.textContent = data.verifiedNumber ? 'Verified destination · ' + data.verifiedNumber :
      'Verify a number in WhatsApp notifications before enabling voice calls.';
    form.hidden = !data.enabled || !data.verifiedNumber || data.optedIn;
    revoke.hidden = !data.optedIn;
    languages.replaceChildren(...data.languages.map(language => new Option(language, language)));
    languages.value = data.language;
    list.replaceChildren();
    if (!data.calls.length) message(list, 'No appointment calls.');
    for (const item of data.calls) {
      const label = item.kind === 'confirmation' ? 'Confirmation call' : item.kind === 'test' ? 'Test call' : 'Reminder call';
      const entry = label + ' · ' + states[item.status] + (item.outcome ? ' · ' + outcomes[item.outcome] : '') +
        ' · ' + CityHealthTime.format(item.updatedAt);
      const row = message(list, entry);
      if (item.awaitingVerification) {
        const confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'btn btn-outline';
        confirm.textContent = 'Confirm I’m on this call';
        confirm.onclick = () => change('/' + item.id + '/verify', {}, 'Call confirmed. Return to the phone conversation.');
        row.append(' ', confirm);
      }
      if (['requested_reschedule', 'requested_cancellation'].includes(item.outcome)) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-outline';
        button.textContent = 'Open appointment';
        button.onclick = () => window.dispatchEvent(new CustomEvent('cityhealth-open-appointment', { detail: item.bookingId }));
        row.append(' ', button);
      }
    }
  }

  async function refresh() {
    if (!visible) return;
    const marker = ++revision;
    try {
      const data = await request();
      if (visible && marker === revision) render(data);
    } catch {
      if (visible && marker === revision) feedback.textContent = 'Voice preferences are unavailable.';
    }
  }

  async function change(path, body, success) {
    const marker = ++revision;
    try {
      const data = await request(path, body);
      if (visible && marker === revision) {
        render(data);
        feedback.textContent = success;
      }
    } catch {
      if (visible && marker === revision) feedback.textContent = 'This request could not be completed. Refresh and check your preferences.';
    }
  }

  function show(isPatient) {
    visible = isPatient;
    panel.hidden = !visible;
    if (visible) refresh();
    else {
      revision++;
      current = null;
      form.reset();
      list.replaceChildren();
      status.textContent = feedback.textContent = identity.textContent = '';
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (current && form.elements.consent.checked) change('', {
      optedIn: true, version: current.policy, language: languages.value,
    }, 'Voice reminder consent saved.');
  };
  revoke.onclick = () => change('', { optedIn: false }, 'Voice reminder consent withdrawn.');
  get('voiceReminderRefresh').onclick = refresh;
  window.addEventListener('cityhealth-session', event => { if (!event.detail) show(false); });

  if (window.location.pathname === '/admin/voice-reminders') {
    const bookingForm = get('voiceTestLookup');
    const result = get('voiceTestPreview');
    const details = get('voiceTestDetails');
    const approval = get('voiceTestConsent');
    const submit = get('voiceTestStart');
    const output = get('voiceTestStatus');
    let model;
    let tracking;
    let monitor;
    let generation = 0;
    get('mainContent').hidden = true;
    get('dashboardContent').hidden = true;
    document.querySelector('.site-skip').href = '#voiceReminderAdmin';
    adminPanel.hidden = false;
    document.title = 'Voice reminder test | CityHealth';

    function display(item) {
      output.textContent = states[item.status] + (item.outcome ? ' · ' + outcomes[item.outcome] : '');
      if (['completed','no_answer','busy','failed','cancelled','unknown','dry_run'].includes(item.status)) clearInterval(monitor);
    }

    bookingForm.onsubmit = async event => {
      event.preventDefault();
      const revision = ++generation;
      model = null;
      tracking = null;
      clearInterval(monitor);
      result.hidden = true;
      approval.checked = false;
      output.textContent = 'Checking appointment…';
      try {
        const response = await auth.request('/admin/voice-reminders/preview/' + encodeURIComponent(bookingForm.elements.booking.value.trim()));
        if (revision !== generation) return;
        model = response;
        details.textContent = response.bookingId + ' · ' + response.doctor + ' · ' + CityHealthTime.format(response.startsAt) + ' · ' +
          response.maskedDestination + (response.dryRun ? ' · Dry run. No outgoing call.' : ' · This will place a real phone call.');
        result.hidden = false;
        submit.disabled = true;
        output.textContent = '';
      } catch {
        if (revision === generation) output.textContent = 'Test call unavailable. Check consent, allowlist, calling hours, and appointment status.';
      }
    };
    approval.onchange = () => { submit.disabled = !approval.checked; };
    submit.onclick = async () => {
      if (!model || !approval.checked) return;
      const revision = generation;
      submit.disabled = true;
      try {
        const item = await auth.request('/admin/voice-reminders', {
          bookingId: model.bookingId, confirmation: model.confirmation, confirmed: true,
        });
        if (revision !== generation) return;
        result.hidden = true;
        tracking = item.id;
        monitor = setInterval(async () => {
          try {
            const updated = await auth.request('/admin/voice-reminders/' + encodeURIComponent(item.id));
            if (tracking === item.id && revision === generation) display(updated);
          } catch {
            if (revision === generation) output.textContent = 'Call status is temporarily unavailable.';
          }
        }, 2000);
        display(item);
      } catch {
        if (revision === generation) output.textContent = 'The test could not be started. Review the appointment again.';
      }
    };
    window.addEventListener('pagehide', () => clearInterval(monitor));
  }

  return { show };
})();
