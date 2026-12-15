'use strict';

window.CityHealthAppointments = (() => {
  const byId = id => document.getElementById(id);
  const booking = byId('manualBooking');
  const form = byId('manualBookingForm');
  const { specialty, doctor, date, slot } = form.elements;
  const feedback = byId('manualBookingFeedback');
  const submit = form.querySelector('[type="submit"]');
  const reviewButton = byId('bookingReviewButton');
  const review = byId('bookingReview');
  const selections = byId('bookingSelections');
  const timezone = byId('bookingTimezoneSelect');
  const auth = window.CityHealthAuth;
  const time = window.CityHealthTime;
  let roster = [];
  let editing = null;
  let followUpFrom = null;
  let bookingUser;
  let bookingVersion = 0;
  let slotVersion = 0;
  let saving = false;
  let checkingReview = false;
  let openingProposal = 0;
  let reviewSlot;
  let available = [];
  let committed = false;

  function options(control, label, values) { control.replaceChildren(new Option(label, ''), ...values); }
  function showDoctors() {
    const matches = roster.filter(entry => entry.specialtyId === specialty.value);
    const empty = specialty.value && !matches.length;
    options(doctor, empty ? 'No doctors available' : 'Choose a doctor',
      matches.map(entry => new Option(entry.name, entry.id)));
    doctor.disabled = !matches.length;
  }

  function selectionMode() {
    reviewSlot = null;
    selections.hidden = false;
    review.hidden = true;
    submit.hidden = true;
    reviewButton.hidden = false;
    reviewButton.disabled = !slot.value;
    timezone.disabled = false;
  }

  async function showReview() {
    if (saving || checkingReview || !form.reportValidity()) return;
    const chosen = available.find(item => item.id === slot.value);
    const clinician = roster.find(entry => entry.id === doctor.value);
    if (!chosen || !clinician) return;
    const revision = slotVersion;
    checkingReview = true;
    reviewButton.disabled = true;
    try {
      const { slot: current } = await fetchSlot(clinician.id, chosen.id);
      if (!booking.open || revision !== slotVersion || slot.value !== chosen.id) return;
      if (current.startsAt !== chosen.startsAt) throw new Error('Slot changed.');
    } catch {
      if (booking.open && revision === slotVersion && slot.value === chosen.id) {
        await loadSlots();
        feedback.textContent = 'That time is no longer available. Choose a current slot.';
      }
      return;
    } finally {
      checkingReview = false;
      if (booking.open) reviewButton.disabled = !slot.value;
    }
    reviewSlot = chosen.id;
    selections.hidden = true;
    review.hidden = false;
    reviewButton.hidden = true;
    submit.hidden = false;
    submit.disabled = false;
    timezone.disabled = true;
    byId('bookingReviewDetails').textContent = clinician.name + ' · ' + clinician.specialty + ' · ' +
      time.format(chosen.startsAt) + ' · Online consultation';
    byId('bookingReviewTitle').focus();
    feedback.textContent = '';
  }

  function fetchSlot(doctorId, slotId) {
    return auth.request('/doctors/' + encodeURIComponent(doctorId) + '/availability/' + encodeURIComponent(slotId));
  }

  async function loadSlots({ slotId, startsAt } = {}) {
    const revision = ++slotVersion;
    const range = time.windowFor(date.value);
    const selectedDoctor = doctor.value;
    available = [];
    options(slot, 'Choose a time', []);
    slot.disabled = true;
    reviewButton.disabled = true;
    if (!selectedDoctor && specialty.value && doctor.disabled) {
      feedback.textContent = 'No doctors are available for this specialty. Choose another specialty.';
    }
    if (!selectedDoctor || !range || !date.validity.valid) return;
    feedback.textContent = 'Checking available times…';
    try {
      const result = await auth.request('/doctors/' + encodeURIComponent(selectedDoctor) + '/availability?' + range);
      if (revision !== slotVersion || !booking.open) return;
      available = result.slots.filter(item => time.localDay(item.startsAt) === date.value);
      options(slot, available.length ? 'Choose a time' : 'No times available', available.map(item => new Option(time.format(item.startsAt, true), item.id)));
      slot.disabled = !available.length;
      const proposed = available.find(item => slotId ? item.id === slotId : item.startsAt === startsAt);
      if (proposed) slot.value = proposed.id;
      reviewButton.disabled = !slot.value;
      feedback.textContent = (slotId || startsAt) && !proposed ? 'That time is no longer available. Choose a current slot.' :
        available.length ? '' : 'No appointment times are available for this doctor on this date. Try another date or doctor.';
    } catch (error) {
      if (booking.open && revision === slotVersion) feedback.textContent = error.status === 401 ?
        'Your session ended. Close this form and sign in again.' : 'Availability could not load. Choose a date to try again.';
    }
  }

  async function open({ appointment, proposal, doctorId, startsAt, followUpFor, isCurrent = () => true } = {}) {
    if (booking.open) return;
    try {
      const user = await auth.ensureUser();
      if (booking.open || !isCurrent()) return;
      if (user?.role !== 'patient') {
        if (user) byId('cityhealthAccountStatus').textContent = 'A patient account is required to book.';
        return;
      }
      bookingUser = user.id;
    } catch {
      byId('cityhealthAccountStatus').textContent = 'The account service is unavailable.';
      return;
    }

    const revision = ++bookingVersion;
    form.reset();
    committed = false;
    editing = appointment?.id || null;
    followUpFrom = editing ? null : followUpFor || null;
    byId('manualBookingTitle').textContent = editing ? 'Reschedule appointment' : followUpFrom ? 'Book a follow-up' : 'Book an appointment';
    submit.textContent = editing ? 'Confirm reschedule' : 'Confirm booking';
    feedback.textContent = proposal ? 'Review the time proposed by HealthBook AI.' : '';
    time.fillSelect(timezone);
    date.min = time.localDay(Date.now());
    const proposedTime = startsAt ?? appointment?.startsAt;
    date.value = Number.isFinite(proposedTime) && proposedTime > Date.now() ? time.localDay(proposedTime) : date.min;
    options(specialty, 'Loading specialties…', []);
    options(doctor, 'Choose a doctor', []);
    doctor.disabled = true;
    options(slot, 'Choose a time', []);
    slot.disabled = true;
    selectionMode();
    booking.showModal();

    try {
      const [directory, catalog] = await Promise.all([auth.request('/directory'), auth.request('/specialties')]);
      if (!booking.open || revision !== bookingVersion) return;
      roster = directory.doctors;
      options(specialty, 'Choose a specialty', catalog.specialties.map(entry => new Option(entry.name, entry.id)));
      const preferred = roster.find(entry => entry.id === (appointment?.doctorId || proposal?.doctor_id || doctorId));
      if (preferred) specialty.value = preferred.specialtyId;
      showDoctors();
      if (preferred) {
        doctor.value = preferred.id;
        await loadSlots({ slotId: proposal?.slot_id, startsAt });
      } else if (!roster.length) feedback.textContent = 'No doctors have been provisioned.';
      else if (proposal || doctorId) feedback.textContent = 'The selected doctor is unavailable. Choose another doctor.';
    } catch (error) {
      if (booking.open && revision === bookingVersion) feedback.textContent = error.status === 401 ?
        'Your session ended. Close this form and sign in again.' : 'The doctor directory could not load.';
    }
  }

  byId('manualBookingButton').addEventListener('click', () => open());
  byId('manualBookingClose').addEventListener('click', () => booking.close());
  booking.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  booking.addEventListener('close', () => { bookingVersion++; slotVersion++; available = []; reviewSlot = null; });
  specialty.addEventListener('change', () => { feedback.textContent = ''; showDoctors(); loadSlots(); });
  doctor.addEventListener('change', () => { feedback.textContent = ''; loadSlots(); });
  date.addEventListener('change', () => { feedback.textContent = ''; loadSlots(); });
  slot.addEventListener('change', () => { reviewButton.disabled = !slot.value; });
  reviewButton.addEventListener('click', showReview);
  byId('bookingEdit').addEventListener('click', () => { selectionMode(); slot.focus(); });
  timezone.addEventListener('change', () => time.setZone(timezone.value));
  window.addEventListener('cityhealth-time-zone', () => {
    if (!booking.open || saving || committed) return;
    const selected = available.find(item => item.id === slot.value);
    time.fillSelect(timezone);
    selectionMode();
    date.min = time.localDay(Date.now());
    if (selected) date.value = time.localDay(selected.startsAt);
    else if (date.value < date.min) date.value = date.min;
    loadSlots({ slotId: selected?.id });
  });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (saving || committed) return;
    if (!reviewSlot) { showReview(); return; }
    const desired = reviewSlot;
    saving = true;
    submit.disabled = true;
    submit.textContent = 'Confirming…';
    const close = byId('manualBookingClose');
    close.disabled = true;
    byId('bookingEdit').disabled = true;
    try {
      const user = await auth.currentUser();
      if (user?.role !== 'patient' || user.id !== bookingUser) {
        feedback.textContent = 'Your session ended or changed. Close this form and sign in to start again.';
        submit.hidden = true;
        return;
      }
      const endpoint = editing ? '/appointments/' + editing + '/reschedule' : '/appointments';
      const { appointment } = await auth.request(endpoint, { slotId: desired, ...(followUpFrom ? { followUpFor: followUpFrom } : {}) });
      if (!appointment?.id || appointment.status !== 'scheduled') throw new Error('Unexpected reservation result');
      committed = true;
      review.hidden = true;
      submit.hidden = true;
      feedback.textContent = 'Confirmed · ' + appointment.id + ' · ' + appointment.doctorName + ' · ' + time.format(appointment.startsAt);
      window.dispatchEvent(new Event('cityhealth-appointments-changed'));
      if (byId('bookingOverlay').classList.contains('is-open')) window.closeBookingFlow?.();
    } catch (error) {
      if (error.status === 409) {
        selectionMode();
        await loadSlots();
        feedback.textContent = 'That time is unavailable or the appointment has changed. Review a current slot.';
      } else {
        feedback.textContent = error.status === 401 ? 'Your session ended. Close this form and sign in again.' :
          'The reservation could not be confirmed. Check your appointments before retrying.';
        if (error.status === 401) submit.hidden = true;
      }
    } finally {
      saving = false;
      close.disabled = false;
      byId('bookingEdit').disabled = false;
      submit.disabled = !reviewSlot || committed;
      submit.textContent = editing ? 'Confirm reschedule' : 'Confirm booking';
    }
  });

  function close() { if (booking.open && !saving) booking.close(); }

  async function openProposal(proposal, isCurrent = () => true) {
    if (booking.open) return;
    const request = ++openingProposal;
    const zone = time.displayZone();
    const current = () => request === openingProposal && zone === time.displayZone() && isCurrent();
    try {
      const { slot: canonical } = await fetchSlot(proposal.doctor_id, proposal.slot_id);
      if (!current()) return;
      if (proposal.starts_at !== undefined && Date.parse(proposal.starts_at) !== canonical.startsAt) {
        throw new Error('Slot time does not match.');
      }
      await open({ proposal, startsAt: canonical.startsAt, isCurrent: current });
    } catch {
      if (current()) {
        const message = document.getElementById('s4SelectedText');
        if (message) message.textContent = 'That appointment time could not be verified. Choose an available time.';
      }
    }
  }

  return { open, openSelection: selection => open(selection), openProposal, close };
})();
