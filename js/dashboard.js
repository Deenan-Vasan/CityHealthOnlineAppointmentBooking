'use strict';

(() => {
  if (window.location.pathname !== '/dashboard') return;
  const byId = id => document.getElementById(id);
  const auth = window.CityHealthAuth;
  const time = window.CityHealthTime;
  const status = byId('dashboardStatus');
  const upcoming = byId('dashboardUpcoming');
  const today = byId('dashboardToday');
  const past = byId('dashboardPast');
  const profile = byId('dashboardProfile');
  const details = byId('appointmentDetails');
  const detailStatus = byId('appointmentDetailsStatus');
  const facts = byId('appointmentFacts');
  const detailActions = byId('appointmentDetailActions');
  const zone = byId('dashboardTimezone');
  let user;
  let records = [];
  let viewedId;
  let listRevision = 0;
  let detailsRevision = 0;
  let listRequest;
  let listQueued = false;
  let pollTimer;
  let displayedDetails;
  let detailsLoading = false;
  let listViewKey;

  const endpoint = id => '/appointments/' + encodeURIComponent(id);
  function button(label, action, primary = false) {
    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'btn ' + (primary ? 'btn-primary' : 'btn-outline');
    control.textContent = label;
    control.addEventListener('click', action);
    return control;
  }

  function text(element, message) {
    const node = document.createElement(element);
    node.textContent = message;
    return node;
  }

  function appointmentStatus(item) {
    const state = item.consultation?.status || item.status;
    if (['ready', 'in_progress'].includes(state) && item.consultation?.rtcConfigured === false) return 'Video unavailable';
    return ({
      scheduled: 'Scheduled', ready: 'Available to join', in_progress: 'In progress',
      completed: 'Completed', cancelled: 'Cancelled', no_show: 'No-show',
    })[state] || 'Status unavailable';
  }

  function statusBadge(item) {
    const badge = text('span', appointmentStatus(item));
    badge.className = 'site-badge';
    badge.dataset.kind = item.status === 'scheduled' ? 'active' : 'neutral';
    return badge;
  }

  function wipe(message) {
    listRevision++;
    detailsRevision++;
    records = [];
    listViewKey = undefined;
    if (!user && !message) return;
    user = null;
    window.CityHealthMobile?.show(false);
    window.CityHealthWhatsApp?.show(false);
    window.CityHealthReminder?.show(false);
    window.CityHealthSchedule?.show(false);
    viewedId = null;
    clearTimeout(pollTimer);
    upcoming.replaceChildren();
    today.replaceChildren();
    past.replaceChildren();
    facts.replaceChildren();
    detailActions.replaceChildren();
    if (details.open) details.close();
    window.CityHealthConsultation.close();
    profile.reset();
    profile.hidden = true;
    byId('dashboardMrn').textContent = '';
    byId('dashboardRole').textContent = '';
    byId('dashboardTitle').textContent = 'Appointments';
    byId('dashboardSubtitle').textContent = '';
    byId('dashboardProfileSummary').textContent = '';
    byId('dashboardBook').hidden = true;
    byId('dashboardTodaySection').hidden = true;
    status.textContent = message || 'Your session ended. Sign in to see appointments.';
    status.append(' ', button('Sign in', initialize, true));
  }

  const documentationLabels = {
    draft: 'Draft awaiting review', pending: 'Summary pending review', approved: 'Summary available',
    unavailable: 'No summary available', expired: 'Summary expired', disabled: 'No summary available',
  };

  function clinicalAction(item) {
    if (item.status !== 'completed') return null;
    if (user.role === 'patient' && item.documentation === 'approved') {
      return button('View approved summary', () => CityHealthClinical.open(item, user.role));
    }
    if (user.role === 'doctor' && !['expired', 'disabled'].includes(item.documentation)) {
      return button('Consultation notes', () => CityHealthClinical.open(item, user.role));
    }
    return null;
  }

  function card(item) {
    const row = document.createElement('article');
    row.className = 'site-appointment';
    const data = document.createElement('div');
    const counterparty = user.role === 'doctor' ? item.patientName : item.doctorName;
    const heading = text('h3', counterparty);
    const schedule = text('p', time.format(item.startsAt) + ' · Online consultation');
    data.append(heading, schedule, text('p', item.id + ' · ' + item.specialty), statusBadge(item));
    const actions = document.createElement('div');
    actions.className = 'site-actions';
    actions.append(button('View details', () => openDetails(item.id)));
    const clinical = clinicalAction(item);
    if (clinical) actions.append(clinical);
    if (item.status === 'completed') data.append(text('p', documentationLabels[item.documentation]));
    if (item.consultation?.canJoin) actions.append(button('Join consultation', () => join(item.id), true));
    row.append(data, actions);
    return row;
  }

  function fill(target, items, message) {
    if (items.length) target.replaceChildren(...items.map(card));
    else target.replaceChildren(text('p', message));
  }

  function render() {
    if (!user) return;
    const now = Date.now();
    const todayKey = time.localDay(now);
    const doctorView = user.role === 'doctor';
    const todayAppointments = doctorView ? records.filter(item => time.localDay(item.startsAt) === todayKey) : [];
    const represented = new Set(todayAppointments.map(item => item.id));
    const active = item => item.status === 'scheduled' && item.endsAt > now && !represented.has(item.id);
    fill(today, todayAppointments.sort((a, b) => a.startsAt - b.startsAt), 'No assigned appointments today.');
    fill(upcoming, records.filter(active).sort((a, b) => a.startsAt - b.startsAt), 'No upcoming appointments.');
    fill(past, records.filter(item => !represented.has(item.id) && !active(item)), 'No appointment history yet.');
  }

  function scheduleRefresh() {
    clearTimeout(pollTimer);
    if (user && !document.hidden) pollTimer = setTimeout(() => refresh(true), 8000);
  }

  function refresh(background = false) {
    if (!user || document.hidden) return;
    if (background === true && user.role === 'patient') void window.CityHealthMobile?.refreshHistory();
    if (listRequest) {
      if (background !== true) listQueued = true;
      return listRequest;
    }
    clearTimeout(pollTimer);
    listRequest = loadAppointments(background === true).finally(() => {
      listRequest = null;
      if (listQueued) {
        listQueued = false;
        refresh(true);
      } else scheduleRefresh();
    });
    return listRequest;
  }

  async function loadAppointments(background) {
    const sequence = ++listRevision;
    if (!background) status.textContent = 'Loading appointments…';
    try {
      const { appointments } = await auth.request('/appointments');
      if (sequence !== listRevision || !user) return;
      records = appointments;
      if (!background) status.textContent = '';
      const day = time.localDay(Date.now());
      const viewKey = JSON.stringify([day, ...records.map(item => [item.id, item.startsAt,
        item.endsAt > Date.now(), item.status, item.documentation, item.followUpFor, item.specialty,
        item.doctorName, item.patientName, appointmentStatus(item), item.consultation?.canJoin])]);
      if (viewKey !== listViewKey) {
        listViewKey = viewKey;
        render();
      }
      const updated = details.open && records.find(item => item.id === viewedId);
      if (updated && displayedDetails && !detailsLoading && (
        displayedDetails.startsAt !== updated.startsAt || displayedDetails.status !== updated.status ||
        displayedDetails.slotId !== updated.slotId || displayedDetails.documentation !== updated.documentation ||
        displayedDetails.consultation?.status !== updated.consultation?.status
      )) void openDetails(updated.id);
    } catch (error) {
      if (sequence !== listRevision) return;
      if (error.status === 401 || error.status === 403) wipe();
      else status.textContent = 'Appointments could not load. Select Refresh to try again.';
    }
  }

  async function join(id) {
    if (!user) return;
    status.textContent = 'Checking your consultation access…';
    try {
      const { appointment } = await auth.request(endpoint(id));
      if (!user) return;
      if (!appointment.consultation?.canJoin) {
        await refresh();
        status.textContent = 'This consultation is no longer available to join.';
        if (details.open && viewedId === id) openDetails(id);
        return;
      }
      if (details.open) details.close();
      status.textContent = '';
      await window.CityHealthConsultation.open(appointment, user);
    } catch (error) {
      if (error.status === 401 || error.status === 403) wipe();
      else status.textContent = 'The consultation could not be opened. Refresh the appointment and try again.';
    }
  }

  function addFacts(item, history) {
    const entries = [
      ['Booking ID', item.id], ['Doctor', item.doctorName], ['Specialty', item.specialty],
      ['Type', item.followUpFor ? 'Follow-up consultation' : 'Online consultation'], ['Scheduled', time.format(item.startsAt)], ['Time zone', time.displayZone()],
      ['Status', appointmentStatus(item)],
    ];
    if (user.role === 'doctor') entries.splice(2, 0, ['Patient', item.patientName]);
    if (!item.consultation?.canJoin && item.consultation?.status === 'scheduled') {
      entries.push(['Join window opens', time.format(item.consultation.opensAt)]);
    }
    if (history.length) {
      const last = history.at(-1);
      entries.push(['Latest update', last.action.replaceAll('_', ' ') + ' · ' + time.format(last.occurredAt)]);
    }
    if (item.consultation?.reference) entries.push(['Consultation reference', item.consultation.reference]);
    facts.replaceChildren(...entries.flatMap(([key, value]) => [text('dt', key), text('dd', value)]));
  }

  function detailControls(item) {
    const controls = [];
    if (user.role === 'patient' && item.status === 'completed' &&
        !records.some(booking => booking.followUpFor === item.id && booking.status === 'scheduled')) {
      controls.push(button('Book follow-up', () => {
        details.close();
        window.CityHealthAppointments.open({ followUpFor: item.id, doctorId: item.doctorId });
      }));
    }
    if (item.consultation?.canJoin) controls.push(button('Join consultation', () => join(item.id), true));
    if (item.status === 'scheduled' && item.startsAt > Date.now() && item.consultation?.status !== 'in_progress') {
      if (user.role === 'patient') controls.push(button('Reschedule', () => {
        details.close();
        window.CityHealthAppointments.open({ appointment: item });
      }));
      let confirmed = false;
      const cancel = button('Cancel appointment', async () => {
        if (!confirmed) {
          detailStatus.textContent = 'Cancel appointment ' + item.id + '? The time will be released.';
          cancel.textContent = 'Confirm cancellation';
          confirmed = true;
          return;
        }
        cancel.disabled = true;
        try {
          await auth.request(endpoint(item.id) + '/cancel', {});
          if (details.open && viewedId === item.id && user) {
            await openDetails(item.id);
            if (details.open && viewedId === item.id) detailStatus.textContent = 'Appointment cancelled.';
          }
          await refresh();
        } catch (error) {
          if (error.status === 401 || error.status === 403) wipe();
          else if (viewedId === item.id) {
            detailStatus.textContent = 'This appointment could not be cancelled. Refresh to check its current status.';
            cancel.disabled = false;
          }
        }
      });
      controls.push(cancel);
    }
    const clinical = clinicalAction(item);
    if (clinical) controls.push(clinical);
    detailActions.replaceChildren(...controls);
  }

  async function openDetails(id) {
    if (!user) return;
    const sequence = ++detailsRevision;
    detailsLoading = true;
    viewedId = id;
    facts.replaceChildren();
    detailActions.replaceChildren();
    detailStatus.textContent = 'Loading appointment details…';
    if (!details.open) details.showModal();
    try {
      const { appointment, history } = await auth.request(endpoint(id));
      if (sequence !== detailsRevision || !user || !details.open) return;
      displayedDetails = appointment;
      detailStatus.textContent = '';
      addFacts(appointment, history);
      detailControls(appointment);
    } catch (error) {
      if (sequence !== detailsRevision) return;
      if (error.status === 401 || error.status === 403) wipe();
      else detailStatus.textContent = 'These appointment details are unavailable.';
    } finally {
      if (sequence === detailsRevision) detailsLoading = false;
    }
  }

  async function initialize() {
    try {
      const signedIn = user ? await auth.currentUser() : await auth.ensureUser();
      if (!signedIn || !['patient', 'doctor'].includes(signedIn.role)) {
        wipe('Sign in with a patient or doctor account to view this dashboard.');
        return;
      }
      user = signedIn;
      const doctorView = user.role === 'doctor';
      window.CityHealthMobile?.show(!doctorView);
      const contact = !doctorView && await window.CityHealthMobile?.refresh();
      if (user?.id !== signedIn.id) return;
      window.CityHealthWhatsApp?.show(!doctorView && Boolean(contact && !contact.demo && !contact.registeredMobile));
      window.CityHealthReminder?.show(!doctorView && Boolean(contact && !contact.demo && !contact.registeredMobile));
      window.CityHealthSchedule?.show(!doctorView);
      byId('dashboardRole').textContent = doctorView ? 'Doctor dashboard' : 'Patient dashboard';
      byId('dashboardTitle').textContent = 'Welcome, ' + user.displayName;
      byId('dashboardSubtitle').textContent = doctorView ? 'Review your assigned schedule and consultations.' :
        'Manage your appointments and join your online consultations.';
      byId('dashboardBook').hidden = doctorView;
      byId('dashboardTodaySection').hidden = !doctorView;
      byId('dashboardProfileSummary').textContent = user.displayName;
      document.title = (doctorView ? 'Doctor dashboard' : 'Patient dashboard') + ' | CityHealth AI';
      time.fillSelect(zone);
      const profilePath = doctorView ? '/doctors/me' : '/patients/me/record';
      const profileUser = user;
      await Promise.all([
        refresh(),
        auth.request(profilePath).then(payload => {
          if (user !== profileUser) return;
          if (doctorView) byId('dashboardProfileSummary').textContent = payload.doctor.name + ' · ' + payload.doctor.specialty;
          else {
            profile.elements.name.value = payload.patient.name;
            byId('dashboardMrn').textContent = payload.patient.mrn;
            profile.hidden = false;
          }
        }).catch(error => {
          if (error.status === 401 || error.status === 403) wipe();
          else if (user === profileUser) byId('dashboardProfileSummary').textContent = 'Profile could not load.';
        }),
      ]);
      if (!doctorView && user === profileUser) {
        let requested;
        try {
          requested = window.sessionStorage.getItem('cityhealth-view-booking');
          window.sessionStorage.removeItem('cityhealth-view-booking');
        } catch {}
        if (/^CH-[A-F0-9]{18}$/.test(requested ?? '')) void openDetails(requested);
        if (window.location.hash === '#mobileContactPanel') byId('mobileContactPanel').scrollIntoView();
      }
    } catch {
      wipe('The dashboard is temporarily unavailable.');
    }
  }

  byId('dashboardBook').addEventListener('click', () => window.CityHealthAppointments.open());
  byId('dashboardRefresh').addEventListener('click', refresh);
  byId('appointmentDetailsClose').addEventListener('click', () => details.close());
  details.addEventListener('close', () => {
    detailsRevision++;
    viewedId = null;
    displayedDetails = null;
    detailsLoading = false;
    facts.replaceChildren();
    detailActions.replaceChildren();
  });
  zone.addEventListener('change', () => time.setZone(zone.value));
  window.addEventListener('cityhealth-open-appointment', event => {
    if (user?.role === 'patient' && /^CH-[A-F0-9]{18}$/.test(event.detail ?? '')) openDetails(event.detail);
  });
  window.addEventListener('cityhealth-time-zone', render);
  window.addEventListener('cityhealth-appointments-changed', refresh);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(pollTimer);
    else refresh(true);
  });
  window.addEventListener('cityhealth-session', event => { if (!event.detail && user) wipe(); });
  window.addEventListener('pageshow', event => {
    if (event.persisted) { wipe(); initialize(); }
  });
  profile.addEventListener('submit', async event => {
    event.preventDefault();
    const feedback = byId('dashboardProfileStatus');
    try {
      const { patient } = await auth.request('/patients/me', { name: profile.elements.name.value.trim() });
      if (!user) return;
      profile.elements.name.value = patient.name;
      byId('dashboardProfileSummary').textContent = patient.name;
      void window.CityHealthMobile?.refresh();
      byId('dashboardTitle').textContent = 'Welcome, ' + patient.name;
      feedback.textContent = 'Profile saved.';
    } catch (error) {
      if (error.status === 401 || error.status === 403) wipe();
      else feedback.textContent = 'The profile could not be saved.';
    }
  });
  initialize();
})();
