'use strict';

(() => {
  const auth = window.CityHealthAuth;
  const time = window.CityHealthTime;
  const status = document.getElementById('directoryStatus');
  const filter = document.getElementById('directoryFilter');
  const grid = document.getElementById('directoryDoctors');
  const panel = document.getElementById('directoryDialog');
  const slots = document.getElementById('directorySlots');
  const date = document.getElementById('directoryDate');
  const slotStatus = document.getElementById('directorySlotStatus');
  const isDashboard = window.location.pathname === '/dashboard';
  const isVoiceAdmin = ['/admin/voice-reminders','/admin/reminders'].includes(window.location.pathname);
  let directoryRevision = 0;
  let slotRevision = 0;
  let chosenDoctor;

  function setNavigation() {
    document.getElementById('mainContent').hidden = isDashboard;
    document.getElementById('dashboardContent').hidden = !isDashboard;
    document.getElementById('voiceWidget').hidden = isDashboard || isVoiceAdmin;
    document.querySelector('.site-skip').href = isDashboard ? '#dashboardContent' : '#mainContent';
    document.querySelector(isDashboard ? '#appointmentsButton' : '[data-home-link]').setAttribute('aria-current', 'page');
    document.querySelectorAll('[data-dashboard-link]').forEach(link => link.addEventListener('click', async event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (isDashboard) return;
      try {
        const user = await auth.ensureUser();
        if (user?.role === 'patient' || user?.role === 'doctor') window.location.assign('/dashboard');
        else if (user?.role === 'administrator' && !isVoiceAdmin) window.location.assign('/admin/reminders');
      } catch {
        document.getElementById('cityhealthAccountStatus').textContent = 'Account service unavailable. Try again.';
      }
    }));
    function accountLabel(user) {
      const role = user?.role;
      document.getElementById('appointmentsButton').textContent = role === 'patient' ? 'Patient dashboard' :
        role === 'doctor' ? 'Doctor dashboard' : role === 'administrator' ? 'Reminder scheduler' : 'Appointments';
    }
    window.addEventListener('cityhealth-session', event => accountLabel(event.detail));
    accountLabel(auth.displayedUser());
  }

  async function loadSlots() {
    if (!chosenDoctor) return;
    const revision = ++slotRevision;
    const doctor = chosenDoctor;
    const day = date.value;
    const range = time.windowFor(day);
    slots.replaceChildren();
    document.getElementById('directoryTimezone').textContent = 'Time zone: ' + time.displayZone();
    if (!range || !date.validity.valid) { slotStatus.textContent = 'Choose a valid appointment date.'; return; }
    slotStatus.textContent = 'Checking available times…';
    try {
      const result = await auth.request('/public/doctors/' + encodeURIComponent(doctor.id) + '/availability?' + range);
      if (!panel.open || revision !== slotRevision) return;
      const starts = result.starts.filter(value => time.localDay(value) === day);
      slotStatus.textContent = starts.length ? 'Choose a time to review your booking.' : 'No published times on this date.';
      for (const startsAt of starts) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'btn btn-outline';
        button.textContent = time.format(startsAt, true);
        button.addEventListener('click', async () => {
          panel.close();
          await window.CityHealthAppointments.openSelection({ doctorId: doctor.id, startsAt });
        });
        slots.append(button);
      }
    } catch {
      if (panel.open && revision === slotRevision) slotStatus.textContent = 'Availability could not load. Choose a date to try again.';
    }
  }

  function openDoctor(doctor) {
    chosenDoctor = doctor;
    document.getElementById('directoryDoctor').textContent = doctor.name;
    document.getElementById('directorySpecialty').textContent = doctor.specialty;
    date.min = time.localDay(Date.now());
    date.value = doctor.nextAvailableAt ? time.localDay(doctor.nextAvailableAt) : date.min;
    if (!panel.open) panel.showModal();
    loadSlots();
  }

  function renderDoctor(doctor) {
    const card = document.createElement('article');
    card.className = 'site-doctor';
    const avatar = document.createElement('span');
    avatar.className = 'site-doctor-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = '+';
    const title = document.createElement('h3');
    title.textContent = doctor.name;
    const specialty = document.createElement('p');
    specialty.textContent = doctor.specialty;
    const next = document.createElement('p');
    next.textContent = doctor.nextAvailableAt ? 'Next available · ' + time.format(doctor.nextAvailableAt) :
      'No published times in the next 31 days';
    const info = document.createElement('div');
    info.append(title, specialty, next);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-outline';
    button.textContent = 'View availability';
    button.addEventListener('click', () => openDoctor(doctor));
    card.append(avatar, info, button);
    return card;
  }

  async function loadDirectory() {
    const revision = ++directoryRevision;
    const selected = filter.value;
    status.textContent = 'Loading doctors…';
    grid.replaceChildren();
    try {
      const query = selected ? '?' + new URLSearchParams({ specialty: selected }) : '';
      const { doctors, specialties } = await auth.request('/public/directory' + query);
      if (revision !== directoryRevision) return;
      filter.replaceChildren(new Option('All specialties', ''), ...specialties.map(item => new Option(item.name, item.id)));
      filter.value = selected;
      grid.replaceChildren(...doctors.map(renderDoctor));
      status.textContent = doctors.length ? doctors.length + (doctors.length === 1 ? ' doctor' : ' doctors') :
        'No doctors are listed for this specialty.';
    } catch {
      if (revision !== directoryRevision) return;
      status.textContent = 'The doctor directory could not load. ';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-outline';
      retry.textContent = 'Try again';
      retry.addEventListener('click', loadDirectory);
      status.append(retry);
    }
  }

  setNavigation();
  const params = new URLSearchParams(window.location.search);
  if (params.get('dashboard') === 'restricted') {
    document.getElementById('cityhealthAccountStatus').textContent = 'This account has no patient or doctor dashboard.';
  }
  if (params.get('signin') === '1') {
    window.history.replaceState(null, '', '/');
    auth.ensureUser().then(user => {
      if (user?.role === 'patient' || user?.role === 'doctor') window.location.assign('/dashboard');
      else if (user?.role === 'administrator') window.location.assign('/admin/reminders');
    }).catch(() => { document.getElementById('cityhealthAccountStatus').textContent = 'Sign-in is temporarily unavailable.'; });
  }
  if (!isDashboard && !isVoiceAdmin) {
    filter.addEventListener('change', loadDirectory);
    date.addEventListener('change', loadSlots);
    document.getElementById('directoryClose').addEventListener('click', () => panel.close());
    window.addEventListener('cityhealth-time-zone', () => { loadDirectory(); if (panel.open) loadSlots(); });
    loadDirectory();
  }
})();
