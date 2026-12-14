'use strict';

window.CityHealthAppointments = (() => {
  const booking = document.getElementById('manualBooking');
  const form = document.getElementById('manualBookingForm');
  const { specialty, doctor, date, slot } = form.elements;
  const feedback = document.getElementById('manualBookingFeedback');
  const submit = form.querySelector('[type="submit"]');
  const history = document.getElementById('appointmentsDialog');
  const list = document.getElementById('appointmentsList');
  const historyStatus = document.getElementById('appointmentsStatus');
  const profile = document.getElementById('appointmentProfile');
  const auth = window.CityHealthAuth;
  const isoDay = time => new Date(time).toISOString().slice(0, 10);
  const utc = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC',
  });
  const formatTime = time => utc.format(new Date(time)) + ' UTC';
  let roster = [];
  let editing = null;
  let bookingVersion = 0;
  let slotVersion = 0;
  let historyVersion = 0;
  let saving = false;
  let historyUser;

  function selectOptions(control, label, options) {
    control.replaceChildren(new Option(label, ''), ...options);
  }

  function showDoctors() {
    selectOptions(doctor, 'Choose a doctor', roster.filter(entry => !specialty.value || entry.specialtyId === specialty.value)
      .map(entry => new Option(entry.name, entry.id)));
  }

  async function loadSlots(preselect) {
    const version = ++slotVersion;
    const selectedDoctor = doctor.value;
    const selectedDate = date.value;
    selectOptions(slot, 'Choose a time', []);
    slot.disabled = true;
    submit.disabled = true;
    if (!selectedDoctor || !selectedDate || !date.validity.valid) return;
    const tomorrow = isoDay(Date.parse(selectedDate + 'T00:00:00Z') + 86400000);
    try {
      const query = new URLSearchParams({ from: selectedDate, to: tomorrow });
      const { slots } = await auth.request('/doctors/' + encodeURIComponent(selectedDoctor) + '/availability?' + query);
      if (version !== slotVersion || !booking.open) return;
      selectOptions(slot, 'Choose a time', slots.map(item => new Option(formatTime(item.startsAt), item.id)));
      slot.disabled = !slots.length;
      submit.disabled = slot.disabled || saving;
      if (preselect) {
        if (slots.some(item => item.id === preselect)) slot.value = preselect;
        else feedback.textContent = 'That time is no longer available. Choose a current slot.';
      } else if (!slots.length) {
        feedback.textContent = 'No available times for this date.';
      }
    } catch {
      if (version === slotVersion && booking.open) feedback.textContent = 'Availability could not load. Try another date or retry.';
    }
  }

  async function open({ appointment, proposal } = {}) {
    if (booking.open) return;
    try {
      const user = await auth.ensureUser();
      if (!user || user.role !== 'patient') {
        if (user) document.getElementById('cityhealthAccountStatus').textContent = 'A patient account is required to book.';
        return;
      }
    } catch {
      document.getElementById('cityhealthAccountStatus').textContent = 'The account service is unavailable.';
      return;
    }
    if (booking.open) return;
    const version = ++bookingVersion;
    form.reset();
    editing = appointment?.id || null;
    document.getElementById('manualBookingTitle').textContent = editing ? 'Reschedule appointment' : 'Choose an appointment time';
    submit.textContent = editing ? 'Confirm reschedule' : 'Confirm booking';
    submit.disabled = true;
    feedback.textContent = proposal ? 'Review the voice assistant’s proposal before confirming.' : '';
    date.min = isoDay(Date.now());
    const proposedTime = typeof proposal?.starts_at === 'string' ? Date.parse(proposal.starts_at) : NaN;
    date.value = Number.isFinite(proposedTime) && proposedTime > Date.now() ? isoDay(proposedTime) : date.min;
    selectOptions(specialty, 'All specialties', []);
    selectOptions(doctor, 'Loading doctors…', []);
    selectOptions(slot, 'Choose a time', []);
    booking.showModal();

    try {
      const [directory, catalog] = await Promise.all([auth.request('/directory'), auth.request('/specialties')]);
      if (!booking.open || version !== bookingVersion) return;
      roster = directory.doctors;
      selectOptions(specialty, 'All specialties', catalog.specialties.map(entry => new Option(entry.name, entry.id)));
      const preferred = roster.find(entry => entry.id === (appointment?.doctorId || proposal?.doctor_id));
      if (preferred) specialty.value = preferred.specialtyId;
      showDoctors();
      if (preferred) doctor.value = preferred.id;
      if (preferred) await loadSlots(proposal?.slot_id);
      else if (!roster.length) feedback.textContent = 'No doctors have been provisioned.';
      else if (proposal) feedback.textContent = 'The proposed doctor is unavailable. Choose a doctor and time.';
    } catch {
      if (booking.open && version === bookingVersion) feedback.textContent = 'The doctor directory could not load.';
    }
  }

  document.getElementById('manualBookingButton').addEventListener('click', event => {
    event.stopPropagation();
    open();
  });
  document.getElementById('manualBookingClose').addEventListener('click', () => booking.close());
  booking.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  booking.addEventListener('close', () => { bookingVersion++; slotVersion++; });
  specialty.addEventListener('change', () => { feedback.textContent = ''; showDoctors(); loadSlots(); });
  doctor.addEventListener('change', () => { feedback.textContent = ''; loadSlots(); });
  date.addEventListener('change', () => { feedback.textContent = ''; loadSlots(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || !slot.value) return;
    const desired = slot.value;
    saving = true;
    submit.disabled = true;
    const close = document.getElementById('manualBookingClose');
    close.disabled = true;
    try {
      const user = await auth.ensureUser();
      if (!user || user.role !== 'patient') {
        feedback.textContent = 'A signed-in patient account is required to confirm this booking.';
        return;
      }
      const path = editing ? '/appointments/' + editing + '/reschedule' : '/appointments';
      const { appointment } = await auth.request(path, { slotId: desired });
      if (!appointment?.id || appointment.status !== 'scheduled') throw new Error('Unexpected booking result');
      feedback.textContent = 'Confirmed · ' + appointment.id + ' · ' + appointment.doctorName + ' · ' + formatTime(appointment.startsAt);
      slot.value = '';
      slot.disabled = true;
      window.dispatchEvent(new Event('cityhealth-appointments-changed'));
      if (document.getElementById('bookingOverlay').classList.contains('is-open')) {
        window.closeBookingFlow?.();
      }
    } catch (error) {
      if (error.status === 409) await loadSlots();
      feedback.textContent = error.status === 409 ? 'That time is no longer available, or this booking can no longer be changed.' :
        error.status === 401 ? 'Your session ended. Sign in and try again.' : 'The reservation could not be confirmed.';
    } finally {
      saving = false;
      close.disabled = false;
      submit.disabled = slot.disabled;
    }
  });

  function button(label, action) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'btn btn-outline';
    control.textContent = label;
    control.addEventListener('click', action);
    return control;
  }

  async function refresh() {
    const version = ++historyVersion;
    try {
      const { appointments } = await auth.request('/appointments');
      if (!history.open || version !== historyVersion) return;
      list.replaceChildren();
      historyStatus.textContent = appointments.length ? '' : 'No appointments yet.';
      for (const item of appointments) {
        const row = document.createElement('li');
        const title = document.createElement('strong');
        title.textContent = item.id + ' · ' + (historyUser.role === 'doctor' ? item.patientName : item.doctorName);
        const details = document.createElement('p');
        details.textContent = formatTime(item.startsAt) + ' · ' + item.status.replace('_', ' ');
        row.append(title, details);
        if (item.status === 'scheduled' && item.startsAt > Date.now()) {
          if (historyUser.role === 'patient') row.append(button('Reschedule', () => open({ appointment: item })));
          row.append(button('Cancel appointment', async () => {
            if (!window.confirm('Cancel appointment ' + item.id + '?')) return;
            try {
              await auth.request('/appointments/' + item.id + '/cancel', {});
              await refresh();
            } catch { historyStatus.textContent = 'This appointment could not be cancelled.'; }
          }));
        }
        if (item.consultation?.canJoin) {
          row.append(button('Join consultation', () => window.CityHealthConsultation.open(item.id, historyUser)));
        } else if (item.consultation?.status === 'scheduled') {
          const opens = document.createElement('p');
          opens.textContent = 'Consultation opens ' + formatTime(item.consultation.opensAt);
          row.append(opens);
        }
        list.append(row);
      }
    } catch {
      if (history.open && version === historyVersion) historyStatus.textContent = 'Unable to load appointments. Sign in and try again.';
    }
  }

  document.getElementById('appointmentsButton').addEventListener('click', async () => {
    if (history.open) return;
    try {
      historyUser = await auth.ensureUser();
      if (!historyUser) return;
      historyStatus.textContent = 'Loading appointments…';
      list.replaceChildren();
      profile.hidden = historyUser.role !== 'patient';
      profile.elements.name.value = historyUser.displayName;
      document.getElementById('appointmentProfileStatus').textContent = '';
      history.showModal();
      if (historyUser.role === 'administrator') historyStatus.textContent = 'This account does not have clinical record access.';
      else await refresh();
    } catch {
      document.getElementById('cityhealthAccountStatus').textContent = 'Appointment history is temporarily unavailable.';
    }
  });
  document.getElementById('appointmentsClose').addEventListener('click', () => history.close());
  document.getElementById('appointmentsRefresh').addEventListener('click', () => {
    if (historyUser?.role !== 'administrator') refresh();
  });
  profile.addEventListener('submit', async event => {
    event.preventDefault();
    const message = document.getElementById('appointmentProfileStatus');
    try {
      const { patient } = await auth.request('/patients/me', { name: profile.elements.name.value.trim() });
      profile.elements.name.value = patient.name;
      message.textContent = 'Profile saved.';
    } catch { message.textContent = 'The profile could not be saved.'; }
  });
  window.addEventListener('cityhealth-appointments-changed', () => {
    if (history.open && historyUser?.role !== 'administrator') refresh();
  });
  function close() { if (history.open) history.close(); }
  return { openProposal: proposal => open({ proposal }), close };
})();
