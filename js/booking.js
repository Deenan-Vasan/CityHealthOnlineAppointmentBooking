/**
 * CityHealth — Voice-First Booking Flow
 * booking.js  (v3 — fully integrated with Agora Conversational AI)
 *
 * LIVE MODE  (CITYHEALTH_CONFIG.LIVE_AGENT = true)
 *   • Opens a dedicated Agora RTC + Conversational AI session when the
 *     booking overlay opens (separate from the widget session).
 *   • Transcripts and structured messages update symptoms and doctor selection.
 *   • Scheduling uses persisted UTC availability. Reservations are confirmed
 *     through the signed-in patient's reservation form.
 *   • Mic button toggles mute / unmute.
 *
 * DEMO MODE  (LIVE_AGENT = false, or Agora not configured)
 *   • Timed auto-play script advances through all 5 steps.
 *   • Tapping the mic fast-forwards the current step.
 */

'use strict';

function chEnsureTranscriptHistory() {
  window.CityHealthTranscriptHistory = window.CityHealthTranscriptHistory || [];
  return window.CityHealthTranscriptHistory;
}

function chLogTranscript(role, step, text) {
  const cleanText = String(text || '').replace(/^"|"$/g, '').trim();
  if (!cleanText) return;
  if (/^(Agent is speaking|Listening|Processing|Connecting to voice agent|Say your mobile number|Describe your symptoms)/i.test(cleanText)) return;

  const normalizeTranscript = (value) => String(value || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

  const history = chEnsureTranscriptHistory();
  const cleanNorm = normalizeTranscript(cleanText);
  const last = history[history.length - 1];

  // The Agora transcript callback can deliver the same finalized agent text more than once.
  // It can also deliver a shorter interim version followed by the complete sentence.
  // Keep one stable transcript item instead of adding duplicates.
  if (last && last.role === role) {
    const lastNorm = normalizeTranscript(last.text);
    if (lastNorm === cleanNorm) return;
    if (cleanNorm.startsWith(lastNorm) || cleanNorm.includes(lastNorm)) {
      last.text = cleanText;
      last.step = step;
      window.dispatchEvent(new CustomEvent('cityhealth-transcript-history-updated'));
      return;
    }
    if (lastNorm.startsWith(cleanNorm) || lastNorm.includes(cleanNorm)) return;
  }

  const duplicateIndex = history.findIndex((item) => item.role === role && normalizeTranscript(item.text) === cleanNorm);
  if (duplicateIndex >= 0) return;

  history.push({ role, step, text: cleanText, time: new Date().toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' }) });
  window.dispatchEvent(new CustomEvent('cityhealth-transcript-history-updated'));
}


/* ============================================================
   Step labels + demo scripts
   ============================================================ */
const STEP_LABELS = [
  '',
  'Step 1 of 5 — Verifying identity',
  'Step 2 of 5 — Describing symptoms',
  'Step 3 of 5 — Doctor recommendation',
  'Step 4 of 5 — Selecting a slot',
  'Step 5 of 5 — Confirming appointment',
];

const DEMO_SCRIPT = {
  1: [
    { who:'agent', delay:400, text:'This is a demo. You can try the booking screens without using a patient record.' },
    { who:'action', delay:1000, fn: () => { populatePatientCard({ name:'Demo patient' }, false); showProfileCard(); } },
    { who:'next', delay:4000 },
  ],
  2: [
    { who:'agent',  delay:400,   text:'Please describe your symptoms. Also, have you noticed any changes in your daily routine? Any specific food that may have caused this?' },
    { who:'listen', delay:4200 },
    { who:'user',   delay:7000,  text:'I have fever and sore throat for 2 days. I had street food yesterday. I\'ve been sleeping late.' },
    { who:'think',  delay:7500 },
    { who:'action', delay:7800,  fn: () => showSymptomTags(['Fever','Sore throat','Poor sleep','Possible food trigger']) },
    { who:'agent',  delay:8500,  text:'Understood. Fever, sore throat, recent street food and disturbed sleep — that\'s helpful. Let me find the right specialist.' },
    { who:'next',   delay:11000 },
  ],
  3: [
    { who:'action', delay:100,   fn: () => populateDoctorList('General Physician', 0) },
    { who:'agent',  delay:400,   text:'Based on your symptoms I recommend our General Medicine department. Dr. Anil Kumar is our top-rated physician — 4.8 stars, ₹500 fee, 12 years experience. Shall I book with Dr. Kumar?' },
    { who:'listen', delay:6200 },
    { who:'user',   delay:8600,  text:'Yes, Dr. Anil Kumar please.' },
    { who:'think',  delay:9100 },
    { who:'agent',  delay:9900,  text:'Perfect. Now let me show you Dr. Kumar\'s available slots.' },
    { who:'next',   delay:11800 },
  ],
  4: [
    { who:'action', delay:100,   fn: () => renderCalendar() },
    { who:'agent',  delay:400,   text:'Are you looking for an appointment today, or would you prefer a future date? I\'ll show you the available slots.' },
    { who:'listen', delay:4200 },
    { who:'user',   delay:6800,  text:'Tomorrow morning please.' },
    { who:'think',  delay:7300 },
    { who:'action', delay:7600,  fn: () => selectCalendarDay(1) },
    { who:'action', delay:7800,  fn: () => highlightSlot('10:30 AM') },
    { who:'agent',  delay:8500,  text:'10:30 AM tomorrow is available. Shall I confirm that slot?' },
    { who:'listen', delay:10500 },
    { who:'user',   delay:12500, text:'Yes, 10:30 AM works perfectly.' },
    { who:'next',   delay:13800 },
  ],
  5: [
    { who:'agent',  delay:300,   text:'Updating your records now…' },
    { who:'action', delay:600,   fn: () => runDbAnimation() },
  ],
};

/* ============================================================
   State
   ============================================================ */
let currentStep        = 1;
let flowRunning        = false;
let stepTimers         = [];
let waveIntervals      = {};
let bookingAgent       = null;
let bookingStop        = null;
let stepLocked         = false;
let listeningStartTime = 0;
const MIN_USER_LISTEN_MS = 1800;

/* ============================================================
   Waveform
   ============================================================ */
const VF_WAVE_H = [4,8,14,20,26,20,14,8,4,7,13,19,26,19,13,7];

function startWave(id, active = true) {
  stopWave(id);
  const el = document.getElementById(id);
  if (!el) return;
  const bars = el.querySelectorAll('.vf-bar');
  if (!bars.length) return;
  let t = 0;
  waveIntervals[id] = setInterval(() => {
    t++;
    bars.forEach((bar, i) => {
      const base   = VF_WAVE_H[(i + t) % VF_WAVE_H.length];
      const amp    = active ? 1 : 0.22;
      const factor = amp * (0.5 + 0.5 * Math.sin(t * 0.32 + i * 0.6));
      bar.style.height = Math.max(2, Math.round(base * factor)) + 'px';
    });
  }, 110);
}

function stopWave(id) {
  if (waveIntervals[id]) { clearInterval(waveIntervals[id]); delete waveIntervals[id]; }
  const el = document.getElementById(id);
  if (el) el.querySelectorAll('.vf-bar').forEach(b => b.style.height = '3px');
}

function stopAllWaves() { Object.keys(waveIntervals).forEach(stopWave); }

/* ============================================================
   Progress + screen navigation
   ============================================================ */
function goToStep(step) {
  stopAllWaves();
  clearAllTimers();

  document.querySelectorAll('.bf-screen').forEach(s => s.classList.remove('active'));
  const screen = document.getElementById('bfScreen' + step);
  if (screen) screen.classList.add('active');

  currentStep = step;
  updateProgress(step);

  const lbl = document.getElementById('bfStepLabel');
  if (lbl) lbl.textContent = STEP_LABELS[step] || '';
}

function updateProgress(step) {
  document.querySelectorAll('.bf-step').forEach(el => {
    const s = parseInt(el.dataset.step, 10);
    el.classList.remove('active', 'done');
    if (s === step) el.classList.add('active');
    if (s <  step)  el.classList.add('done');
  });
  document.querySelectorAll('.bf-step-line').forEach((line, i) => {
    line.classList.toggle('done', i + 1 < step);
  });
}

/* ============================================================
   Per-screen UI helpers
   ============================================================ */
function setScreenState(step, state) {
  const pill   = document.getElementById(`s${step}Pill`);
  const label  = document.getElementById(`s${step}PillLabel`);
  const micBtn = document.getElementById(`s${step}MicBtn`);
  const hint   = document.getElementById(`s${step}MicHint`);

  if (pill) {
    pill.className = 'vf-state-pill';
    if (state === 'listening')  pill.classList.add('is-listening');
    if (state === 'thinking')   pill.classList.add('is-thinking');
    if (state === 'confirming') pill.classList.add('is-confirming');
  }

  const labels = { speaking:'Agent speaking…', listening:'Listening…', thinking:'Processing…', confirming:'Confirmed!' };
  if (label) label.textContent = labels[state] || 'Speaking…';

  if (micBtn) {
    micBtn.classList.remove('is-listening', 'is-muted');
    if (state === 'listening') micBtn.classList.add('is-listening');
    if (state === 'thinking')  micBtn.classList.add('is-muted');
  }

  const hints = { speaking:'Agent is speaking…', listening:'Listening — speak now', thinking:'Processing…', confirming:'Appointment confirmed!' };
  if (hint) hint.textContent = hints[state] || '';

  startWave(`s${step}Wave`, state !== 'idle');
}

function setAgentText(step, text) {
  const el = document.getElementById(`s${step}AgentBubble`);
  if (el) {
    el.textContent = `"${text}"`;
    el.dataset.hasTranscript = '1'; // stop state-fallback from overwriting
  }
  chLogTranscript('ai', step, text);
}

function setUserText(step, text, options = {}) {
  const el = document.getElementById(`s${step}UserText`);
  if (el) {
    el.textContent = text ? `"${text}"` : 'Listening for your voice…';
    el.classList.toggle('has-content', !!text);
    if (text) el.dataset.hasTranscript = '1';
  }
  if (text && options.log !== false) chLogTranscript('user', step, text);
}

/* ============================================================
   Context card actions
   ============================================================ */
function cleanPatientMention(text) {
  return String(text || '')
    .replace(/[\"“”]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function symptomsFromUserMention(symptoms, userText) {
  const stableComplaint = cleanPatientMention(symptomMentionText);
  const spokenText = cleanPatientMention(userText || lastUserText);
  const hasSignalSymptoms = Array.isArray(symptoms) && symptoms.length;
  const signalList = hasSignalSymptoms
    ? symptoms.map(s => cleanPatientMention(s)).filter(Boolean)
    : [];

  // Prefer the patient's original Step 2 complaint. Do not overwrite it with
  // later follow-up answers such as food/routine details.
  const displayText = stableComplaint || spokenText || signalList.join(', ') || 'Symptoms mentioned';
  return {
    displayText,
    tagList: [displayText]
  };
}

function looksLikeSymptomComplaint(text) {
  const value = cleanPatientMention(text).toLowerCase();
  if (!value) return false;
  return /\b(fever|sore throat|throat|cough|cold|headache|body ache|body pain|pain|runny nose|fatigue|tired|chest pain|stomach pain|nausea|vomiting|dizziness|breathless|shortness of breath|rash|itching|ear pain)\b/i.test(value);
}

function showSymptomTags(symptoms, userText = lastUserText) {
  const mention = symptomsFromUserMention(symptoms, userText);
  const list = mention.tagList;

  // Show what the patient actually mentioned in the Step 2 context card.
  const card = document.getElementById('s2ContextCard');
  const wrap = document.getElementById('s2SymptomTags');
  if (wrap) {
    wrap.innerHTML = '';
    list.forEach((s, i) => {
      const tag = document.createElement('span');
      tag.className = 'vf-symptom-tag';
      tag.style.animationDelay = (i * 80) + 'ms';
      tag.textContent = s;
      wrap.appendChild(tag);
    });
  }
  if (card) card.style.display = '';

  // After symptoms are mentioned, update the persistent patient card on the left
  // with the user's spoken data rather than a generic detected-symptom fallback.
  updatePatientCardSymptoms(mention.displayText);
}

function showProfileCard() {
  const v = document.getElementById('s1VerifyingCard');
  const p = document.getElementById('s1ProfileCard');
  if (v) v.style.display = 'none';
  if (p) { p.style.display = ''; }
}

function highlightSlot(time) {
  if (bookingAgent) return;
  const normalizedTime = String(time || '').toUpperCase().trim();
  if (selectedCalDay === 0) {
    const slotMinutes = slotTimeToMinutes(normalizedTime);
    const now = new Date();
    const nowMinutes = (now.getHours() * 60) + now.getMinutes();
    if (slotMinutes !== null && slotMinutes <= nowMinutes) {
      return;
    }
  }
  let matchedVisibleSlot = false;
  document.querySelectorAll('#bfScreen4 .vf-slot').forEach(el => {
    const isMatch = el.dataset.time === normalizedTime;
    el.classList.toggle('vf-slot--selected', isMatch);
    if (isMatch) matchedVisibleSlot = true;
  });
  if (!matchedVisibleSlot) return;
  // Build a human-readable date label from the selected calendar day
  const d = new Date();
  d.setDate(d.getDate() + (selectedCalDay ?? 1));
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const dateLabel = (selectedCalDay === 0 ? 'Today' : selectedCalDay === 1 ? 'Tomorrow'
    : `${d.getDate()} ${months[d.getMonth()]}`);
  confirmedDateTime.time = time;
  confirmedDateTime.date = dateLabel + ' ' + d.getFullYear();
  const selEl2 = document.getElementById('s4SelectedText');
  if (selEl2) selEl2.textContent = `${offsetToDateLabel(selectedCalDay ?? 1)} · ${time} selected`;
}

/* ── Populate step 5 confirmation card with real booking data ─ */
function populateConfirmCard() {
  const set = (id, val) => { const el = document.getElementById(id); if (el && val) el.textContent = val; };

  // Keep confirmation card synced with the latest spoken appointment details.
  captureAppointmentFromText(lastAgentTranscript || (document.getElementById('s5AgentBubble') || {}).textContent || '');

  // Doctor details — use the latest confirmed doctor, fallback to recommended doctor.
  const recName = document.querySelector('#s3DocList .doc-list-item.is-recommended .doc-list-name');
  const docName = confirmedDoctor.name || (recName && recName.textContent) || 'Dr. Anil Kumar';
  const docSpec = specialtyFromDoctorName(docName) || confirmedDoctor.spec || currentDoctorListSpecialty || 'General Physician';

  set('cDocName', docName);
  set('cDocSpec', docSpec);
  set('cDate',    confirmedDateTime.date || 'Today');
  set('cTime',    confirmedDateTime.time || '—');

  // Patient details from the verified profile card
  const patName = document.getElementById('s1PatientName');
  const patId   = document.getElementById('s1PatientId');
  if (patName && patId) {
    const el = document.getElementById('cPatient');
    if (el) el.textContent = `${patName.textContent} · ${patId.textContent.replace('Patient ID: ','')}`;
  }
}

function runDbAnimation() {
  const fill = document.getElementById('dbBarFill');
  const s1   = document.getElementById('dbStep1');
  const s2   = document.getElementById('dbStep2');
  const s3   = document.getElementById('dbStep3');
  if (fill) fill.style.width = '0%';

  const tick = (ms, fn) => { const t = setTimeout(fn, ms); stepTimers.push(t); return t; };
  tick(100,  () => { if (fill) fill.style.width = '35%'; });
  tick(1200, () => { if (s1) s1.style.opacity='0.6'; if (s2) s2.style.opacity='1'; if (fill) fill.style.width='65%'; });
  tick(2300, () => { if (s2) s2.style.opacity='0.6'; if (s3) s3.style.opacity='1'; if (fill) fill.style.width='92%'; });
  tick(3200, () => {
    if (fill) fill.style.width = '100%';
    [s1,s2,s3].forEach(el => {
      if (!el) return;
      const ico = el.querySelector('i');
      if (ico) { ico.classList.remove('ti-loader-2','spin'); ico.classList.add('ti-circle-check'); ico.style.color='#22c55e'; }
    });
  });
  tick(4000, () => {
    const db = document.getElementById('s5DbCard');
    const cn = document.getElementById('s5ConfirmCard');
    if (db) db.style.display = 'none';
    if (cn) cn.style.display = '';
    setScreenState(5, 'confirming');
    // In live mode the AI agent already spoke the real confirmation — do NOT
    // overwrite the transcript with hardcoded demo text.  Only set the fallback
    // bubble in demo mode (or as a last-resort fallback using real booking data).
    if (!bookingAgent?.isConnected) {
      setAgentText(5, 'Demo selection: Dr. Anil Kumar tomorrow at 10:30 AM.');
    } else {
      // Build the fallback bubble from actual confirmed booking data so it is
      // accurate if the live transcript hasn't populated the bubble yet.
      const liveDoc  = confirmedDoctor.name || 'your doctor';
      const liveDate = confirmedDateTime.date || 'your appointment date';
      const liveTime = confirmedDateTime.time || 'your appointment time';
      const liveFee  = confirmedDoctor.fee ? (' Fee is ' + confirmedDoctor.fee + ', payable at the clinic.') : '';
      setAgentText(5, 'You selected ' + liveDoc + ' for ' + liveDate + ' at ' + liveTime + '.' + liveFee + ' No appointment has been reserved.');
    }
    const row = document.getElementById('s5UserRow');
    if (row) row.style.visibility = 'visible';
    setUserText(5, 'Thank you!');
  });
}

/* ============================================================
   Timer helpers
   ============================================================ */
function clearAllTimers() {
  stepTimers.forEach(clearTimeout);
  stepTimers = [];
}

function after(ms, fn) {
  const t = setTimeout(() => { if (flowRunning) fn(); }, ms);
  stepTimers.push(t);
  return t;
}

/* ============================================================
   Demo auto-play
   ============================================================ */
function runDemoStep(step) {
  const script = DEMO_SCRIPT[step];
  if (!script) return;
  setScreenState(step, 'speaking');

  script.forEach(entry => {
    after(entry.delay, () => {
      switch (entry.who) {
        case 'agent':  setAgentText(step, entry.text); setScreenState(step, 'speaking'); break;
        case 'listen': setScreenState(step, 'listening'); break;
        case 'think':  setScreenState(step, 'thinking'); break;
        case 'user':   setUserText(step, entry.text); break;
        case 'action': entry.fn && entry.fn(); break;
        case 'next':
          if (step < 5) { goToStep(step + 1); runDemoStep(step + 1); }
          break;
      }
    });
  });
}

/* ============================================================
   LIVE MODE — Agora session for the booking flow
   ============================================================ */
function isLiveMode() {
  return !!(
    typeof CITYHEALTH_CONFIG !== 'undefined' &&
    CITYHEALTH_CONFIG.LIVE_AGENT &&
    typeof CityHealthAgora !== 'undefined'
  );
}

async function startBookingAgent() {

  if (!isLiveMode()) return false;

  // Create a fresh agent instance specifically for the booking flow
  const agent = new CityHealthAgora(CITYHEALTH_CONFIG);
  bookingAgent = agent;

  /* ── State → pill + fallback bubble text
     Debounced: UI only updates if state hasn't changed in 350ms.
     Prevents flicker when agent briefly pauses mid-sentence.
  ── */
  let _stateDebounce = null;
  let _lastState     = null;

  bookingAgent.on('state-change', ({ state }) => {
    if (!flowRunning || bookingAgent !== agent) return;
    _lastState = state;

    clearTimeout(_stateDebounce);
    _stateDebounce = setTimeout(() => {
      if (!flowRunning || bookingAgent !== agent || !agent.isConnected || _lastState !== state) return;
      const map = { speaking:'speaking', listening:'listening', thinking:'thinking', idle:'listening' };
      setScreenState(currentStep, map[state] || 'speaking');

      // Only restart wave on meaningful state transitions
      const waveActive = state === 'speaking' || state === 'thinking';
      startWave(`s${currentStep}Wave`, waveActive);

      const agentEl = document.getElementById(`s${currentStep}AgentBubble`);
      const userEl  = document.getElementById(`s${currentStep}UserText`);
      if (agentEl && !agentEl.dataset.hasTranscript) {
        if (state === 'speaking')  agentEl.textContent = '"Agent is speaking…"';
        if (state === 'listening') agentEl.textContent = '"Listening for your response…"';
        if (state === 'thinking')  agentEl.textContent = '"Processing your request…"';
      }
      if (userEl && state === 'thinking' && !userEl.dataset.hasTranscript) {
        userEl.textContent = 'Processing your speech…';
      }
    }, 350);
  });

  /* ── UI signals from LLM _publish_message tool ─────────────
     LLM calls _publish_message(content: JSON) at exactly the
     right conversational moment; frontend just executes the action.
  ────────────────────────────────────────────────────────── */
  bookingAgent.on('ui-signal', (signal) => {
    if (!flowRunning || bookingAgent !== agent || bookedByVoice) return;
    handleUISignal(signal);
  });

  /* ── Agent transcript → agent bubble on current screen ──
     Only update bubble text when the turn is FINAL (agent finished
     speaking that sentence). Non-final = LLM generating, TTS not
     played yet — showing it early makes the transcript feel ahead
     of the audio and confuses users.
  ── */
  bookingAgent.on('agent-transcript', ({ text, final, turnId }) => {
    if (voiceConfirmationSpeech && /^your appointment is confirmed/i.test(text.trim())) {
      voiceConfirmationSpeech.turn = turnId;
    }
    if (!flowRunning || bookingAgent !== agent) return;
    if (final) setAgentText(currentStep, text);
    lastAgentTranscript = text; // always store latest
    if (!bookedByVoice) handleAgentTranscript(text);
    setScreenState(currentStep, 'speaking');
  });

  /* ── User transcript → user row on current screen ── */
  bookingAgent.on('turn-end', ({ turnId }) => {
    if (turnId != null && voiceConfirmationSpeech?.turn === turnId) voiceConfirmationSpeech.ended = true;
  });

  bookingAgent.on('user-transcript', ({ text, final, turnId }) => {
    if (!flowRunning || bookingAgent !== agent || bookedByVoice) return;
    setUserText(currentStep, text, { log: !!final });
    if (!final) setScreenState(currentStep, 'thinking');
    if (final) {
      if (!confirmFromFinalTranscript(text, turnId)) onUserTurnComplete(text);
    }
  });

  /* ── Connection banner ── */
  bookingAgent.on('connected', () => {
    document.getElementById('bookingOverlay').dataset.voiceMode = 'live';
    if (!bookingZoneMatches(agent)) void syncBookingTime();
  });

  bookingAgent.on('error', ({ message }) => {
    if (flowRunning && bookingAgent === agent) showBookingBanner(message);
  });
  bookingAgent.on('disconnected', () => {
    if (flowRunning && bookingAgent === agent && !bookedByVoice && !voiceConfirming) offerBookingDemo();
  });

  setScreenState(2, 'connecting');
  return agent.start('booking');
}

async function stopBookingAgent() {
  const agent = bookingAgent;
  bookingAgent = null;
  bookingTimeSync = null;
  if (agent) {
    bookingStop = agent.stop().finally(() => { bookingStop = null; });
  }
  await bookingStop;
}

/* ============================================================
   Doctor roster — drives dynamic card population
   ============================================================ */
const DOCTOR_ROSTER = {
  'anil kumar':    { name:'Dr. Anil Kumar',   spec:'General Physician',   fee:'₹500',  av:'AK', reason:'Matched for fever, cold & body aches' },
  'sunita rao':    { name:'Dr. Sunita Rao',   spec:'ENT Specialist',      fee:'₹700',  av:'SR', reason:'Matched for throat, ear & sinus symptoms' },
  'meera iyer':    { name:'Dr. Meera Iyer',   spec:'Dermatologist',       fee:'₹800',  av:'MI', reason:'Matched for skin, hair & nail concerns' },
  'rajiv menon':   { name:'Dr. Rajiv Menon',  spec:'Orthopaedic Surgeon', fee:'₹900',  av:'RM', reason:'Matched for joint, bone & muscle pain' },
  'priya nair':    { name:'Dr. Priya Nair',   spec:'Gynaecologist',       fee:'₹900',  av:'PN', reason:'Matched for women\'s health concerns' },
  'suresh pillai': { name:'Dr. Suresh Pillai',spec:'Cardiologist',        fee:'₹1200', av:'SP', reason:'Matched for heart & BP concerns' },
};

let lastUserText       = '';
let symptomMentionText = ''; // first Step 2 complaint from patient; keep stable across follow-up answers
let lastAgentTranscript = ''; // last agent text, re-checked after step transitions
// stepLocked declared in state block above

/* ── Advance screens based on agent speaking turn count ──────
   Turn 1 = greeting (stay on step 1, user answers)
   Turn 2 = agent recommends doctor  → show step 2
   Turn 3 = agent asks for mobile    → show step 3
   Turn 4 = agent offers slots       → show step 4
   Turn 5 = agent confirms booking   → show step 5
   ─────────────────────────────────────────────────────────── */
/* ============================================================
   handleUISignal — dispatches _publish_message actions from LLM
   ============================================================ */
function handleUISignal(signal) {
  if (!signal || signal.type !== 'ui_signal') return;
  const { action } = signal;

  switch (action) {

    case 'booking_proposal':
      if (currentBookingSignal(signal) && typeof signal.doctor_id === 'string' && typeof signal.slot_id === 'string') {
        void openLiveBookingProposal(signal);
      }
      break;

    case 'booking_decline':
      if (voiceReview?.id === signal.proposal_id) void discardVoiceReview();
      break;

    case 'availability_date':
      if (currentBookingSignal(signal) && typeof signal.doctor_id === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(signal.local_date)) {
        const agent = bookingAgent;
        const request = ++liveDateRequest;
        void window.CityHealthAuth.request('/directory').then(({ doctors }) => {
          const doctor = doctors.find(item => item.id === signal.doctor_id);
          if (!doctor || request !== liveDateRequest || bookingAgent !== agent || !currentBookingSignal(signal)) return;
          if (voiceReview && (voiceReview.doctorId !== doctor.id ||
              window.CityHealthTime.localDay(voiceReview.startsAt) !== signal.local_date)) void discardVoiceReview();
          confirmedDoctor = { id: doctor.id, name: doctor.name, spec: doctor.specialty };
          if (currentStep < 4) goToStep(4);
          renderCalendar(undefined, signal.local_date);
        }).catch(() => {});
      }
      break;

    case 'symptoms_collected':
      if (voiceReview) void discardVoiceReview();
      showSymptomTags(signal.symptoms, symptomMentionText || lastUserText);
      break;

    case 'advance_step': {
      const target = Number(signal.step);
      // Live identity and the initial screen come from the authenticated account
      if (target === 2) {
        break;
      }
      // Step 2→3 requires user to have described symptoms first
      if (target === 3 && currentStep === 2 && !lastUserText.trim()) {
        break;
      }
      // Allow refresh on step 3 (department change) without strict one-step rule
      const isRefresh = target === 3 && currentStep === 3;
      if (!isRefresh && (!target || target !== currentStep + 1 || target > 5)) {
        break;
      }
      after(600, async () => {
        if (target === 3) {
          const transcriptText = (document.getElementById('agentTranscript') || {}).textContent || '';
          const specialty = resolveStep3Specialty(signal, transcriptText, {
            allowTranscript: !isRefresh,
            allowSymptomFallback: !isRefresh,
          });
          populateDoctorList(specialty, 0);
          confirmedDoctor.spec = specialty;
          if (isRefresh) return; // just refresh list, don't re-advance
        }
        if (target === 4) {
          // Calendar and agent must use the same doctor-specific slot source.
          // If the UI signal did not include slots, fetch the selected doctor's
          // slots before rendering. This prevents the calendar from showing stale
          // default slots (for example 5:30 PM) while the agent is talking about
          // a different doctor such as Dr. Rajiv Menon.
          if (signal.name) confirmedDoctor.name = signal.name;
          const transcriptText = (document.getElementById('agentTranscript') || {}).textContent || '';
          const spokenDoctor = extractDoctorNameFromText(transcriptText);
          if (!confirmedDoctor.name && spokenDoctor) confirmedDoctor.name = spokenDoctor;
          if (!confirmedDoctor.spec) confirmedDoctor.spec = specialtyFromDoctorName(confirmedDoctor.name || spokenDoctor) || currentDoctorListSpecialty || 'General Physician';

          if (!bookingAgent && (signal.morning_slots || signal.evening_slots)) {
            currentDoctorSlots = {
              morning: signal.morning_slots || [],
              evening: signal.evening_slots || [],
            };
          } else {
            await fetchDoctorSlots(confirmedDoctor.name, confirmedDoctor.spec, signal.doctor_id);
          }
          renderCalendar(currentDoctorSlots);
        }
        if (target === 5) {
          if (bookingAgent?.isConnected) return;
          populateConfirmCard();
          goToStep(5);
          runDbAnimation();
          return;
        }
        goToStep(target);
        setScreenState(target, target === 2 ? 'listening' : 'speaking');
        startWave(`s${target}Wave`, target !== 2);
      });
      break;
    }

    /* ── Refresh doctor list in-place (specialty changed on step 3) ── */
    case 'update_doctors': {
      const transcriptText = (document.getElementById('agentTranscript') || {}).textContent || '';
      const specialty = resolveStep3Specialty(signal, transcriptText, {
        allowTranscript: currentStep !== 3,
        allowSymptomFallback: currentStep !== 3,
      });
      confirmedDoctor.spec = specialty;
      populateDoctorList(specialty, signal.recommended_index || 0);
      break;
    }

    /* ── Doctor confirmed — capture name + slots ─────────────── */
    case 'doctor_confirmed': {
      if (voiceReview && signal.doctor_id !== voiceReview.doctorId) void discardVoiceReview();
      if (signal.name) confirmedDoctor.name = signal.name;
      else if (currentRecommendedDoctor?.name) confirmedDoctor.name = currentRecommendedDoctor.name;

      const selectedSpec = signal.name
        ? (specialtyFromDoctorName(signal.name) || normalizeSpecialtyFromText(signal.specialty) || normalizeSpecialtyFromText(signal.name))
        : (currentDoctorListSpecialty || confirmedDoctor.spec || normalizeSpecialtyFromText(signal.specialty));

      if (selectedSpec) {
        confirmedDoctor.spec = selectedSpec;

        // Keep the right-side department card synced with the selected doctor.
        // Example: selecting Dr. Rajiv Menon / Dr. Amit Bose must keep showing
        // Orthopaedic, even if the backend sends stale ENT context during the
        // follow-up "please proceed" turn.
        const deptEl = document.getElementById('s3DeptName');
        if (deptEl) deptEl.textContent = selectedSpec;
        populateDoctorList(selectedSpec, 0);
      }

      if (signal.fee) confirmedDoctor.fee = signal.fee;
      else if (!confirmedDoctor.fee && currentRecommendedDoctor?.fee) confirmedDoctor.fee = currentRecommendedDoctor.fee;
      // Capture slots from signal directly. If slots are not supplied, fetch the
      // selected doctor's real slots immediately so the schedule screen cannot
      // fall back to stale/default slots.
      if (!bookingAgent && (signal.morning_slots || signal.evening_slots)) {
        currentDoctorSlots = {
          morning: signal.morning_slots || [],
          evening: signal.evening_slots || [],
        };
      } else {
        fetchDoctorSlots(confirmedDoctor.name, confirmedDoctor.spec, signal.doctor_id);
      }
      break;
    }

    case 'select_date': {
      // Support both numeric offset and day name (e.g. "saturday")
      let offset = Number(signal.offset);
      if (isNaN(offset) || signal.day) {
        offset = dayNameToOffset(signal.day || signal.offset || '');
      }
      selectCalendarDay(isNaN(offset) ? 0 : offset);
      break;
    }

    case 'highlight_slot':
      if (signal.time) {
        const normalizedTime = normalizeAppointmentTime(signal.time) || String(signal.time).toUpperCase().trim();
        confirmedDateTime.time = normalizedTime;
        highlightSlot(normalizedTime);
      }
      break;

    default:
  }
}

/* ── Unlock stepLocked and immediately re-check the last transcript ──
   Fixes the race where a transcript arrived while stepLocked=true
   (during a step transition) and so the next-step keywords were missed.
─────────────────────────────────────────────────────────────────── */
function unlockAndRetry() {
  stepLocked = false;
  if (lastAgentTranscript && flowRunning) {
    handleAgentTranscript(lastAgentTranscript);
  }
}

/* ── Populate patient profile card (screen 1) ─────────────── */
function populatePatientCard(patient, authenticated) {
  const name = patient.name || 'Patient';
  const initials = name.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase() || 'PT';
  document.getElementById('s1PatientAv').textContent = initials;
  document.getElementById('s1PatientName').textContent = name;
  document.getElementById('s1PatientId').textContent = authenticated ? 'Signed-in patient' : 'Demo account';
  document.getElementById('s1ProfileCard').querySelector('.verified-badge').hidden = !authenticated;
  document.getElementById('s1LastVisit').textContent = '—';
  document.getElementById('s1TotalVisits').textContent = '—';
  document.getElementById('s1DiagnosisCard').style.display = 'none';
}

function updatePatientCardSymptoms(symptoms) {
  const symptomText = Array.isArray(symptoms)
    ? symptoms.map(s => cleanPatientMention(s)).filter(Boolean).join(', ')
    : cleanPatientMention(symptoms);
  const displayText = symptomText || 'Symptoms mentioned';

  const symptomEl = document.getElementById('s1Diagnosis');
  const detailEl = document.getElementById('s1Medication');
  const dx = document.getElementById('s1DiagnosisCard');

  if (symptomEl) symptomEl.textContent = displayText;
  if (detailEl) detailEl.textContent = displayText;
  if (dx) dx.style.display = '';
}

/* Doctor recommendations and slot selection. */
let doctorListRequestSeq = 0;
let currentDoctorListSpecialty = '';
let currentRecommendedDoctor = null;

function resolveStep3Specialty(signal = {}, transcriptText = '', { allowTranscript = false, allowSymptomFallback = false } = {}) {
  // Prefer explicit doctor names because they uniquely identify the department.
  const doctorText = signal.name || signal.doctor || signal.doctor_name || signal.selected_doctor || '';
  const byDoctor = specialtyFromDoctorName(doctorText);
  if (byDoctor) return byDoctor;

  // Then trust explicit structured specialty/department fields.
  const byStructuredSpecialty = normalizeSpecialtyFromText(signal.specialty || signal.department || signal.dept || '');
  if (byStructuredSpecialty) return byStructuredSpecialty;

  // Some agents put doctor/specialty text in a generic message field.
  const genericText = signal.text || signal.message || signal.transcript || '';
  const byGenericDoctor = specialtyFromDoctorName(genericText);
  if (byGenericDoctor) return byGenericDoctor;
  const byGenericSpecialty = normalizeSpecialtyFromText(genericText);
  if (byGenericSpecialty) return byGenericSpecialty;

  // On step 3, do not let vague follow-up turns like "Please proceed" or
  // stale backend context reset the doctor list back to ENT. Keep the current
  // displayed department unless a new doctor/specialty is explicitly named.
  if (currentStep === 3 && currentDoctorListSpecialty) return currentDoctorListSpecialty;

  if (allowTranscript) {
    const byTranscriptDoctor = specialtyFromDoctorName(transcriptText);
    if (byTranscriptDoctor) return byTranscriptDoctor;
    const byTranscriptSpecialty = normalizeSpecialtyFromText(transcriptText);
    if (byTranscriptSpecialty) return byTranscriptSpecialty;
  }

  if (allowSymptomFallback) return detectSpecialty(lastUserText);
  return confirmedDoctor.spec || currentDoctorListSpecialty || 'General Physician';
}

function populateDoctorList(specialty, recommendedIdx = 0) {
  specialty = normalizeSpecialtyFromText(specialty) || specialty || 'General Physician';
  currentDoctorListSpecialty = specialty;

  // Update department header immediately.
  const deptEl = document.getElementById('s3DeptName');
  if (deptEl) deptEl.textContent = specialty;

  // Prevent a slower, older request (for example ENT) from overwriting the
  // currently selected doctor department (for example Dr. Rajiv Menon → Orthopaedic).
  const requestId = ++doctorListRequestSeq;
  const live = Boolean(bookingAgent);

  const fallback = {
    'General Physician': [
      { name:'Dr. Anil Kumar', av:'AK', rating:'4.8', fee:'₹500', exp:'12 yrs' },
      { name:'Dr. Priya Sharma', av:'PS', rating:'4.6', fee:'₹450', exp:'8 yrs' },
      { name:'Dr. Rajan Das', av:'RD', rating:'4.7', fee:'₹500', exp:'15 yrs' },
    ],
    'ENT Specialist': [
      { name:'Dr. Sunita Rao', av:'SR', rating:'4.9', fee:'₹700', exp:'18 yrs' },
      { name:'Dr. Vikram Joshi', av:'VJ', rating:'4.5', fee:'₹650', exp:'10 yrs' },
      { name:'Dr. Nandini Pillai', av:'NP', rating:'4.7', fee:'₹700', exp:'14 yrs' },
    ],
    'Orthopaedic': [
      { name:'Dr. Rajiv Menon', av:'RM', rating:'4.9', fee:'₹900', exp:'20 yrs' },
      { name:'Dr. Amit Bose', av:'AB', rating:'4.6', fee:'₹850', exp:'12 yrs' },
      { name:'Dr. Kavya Rao', av:'KR', rating:'4.7', fee:'₹900', exp:'16 yrs' },
      { name:'Dr. Sunil Mathur', av:'SM', rating:'4.5', fee:'₹850', exp:'10 yrs' },
    ],
    'Dermatologist': [
      { name:'Dr. Meera Iyer', av:'MI', rating:'4.8', fee:'₹800', exp:'11 yrs' },
      { name:'Dr. Sanjay Kapoor', av:'SK', rating:'4.6', fee:'₹750', exp:'9 yrs' },
      { name:'Dr. Lakshmi Suresh', av:'LS', rating:'4.7', fee:'₹800', exp:'13 yrs' },
    ],
    'Cardiologist': [
      { name:'Dr. Suresh Pillai', av:'SP', rating:'4.9', fee:'₹1200', exp:'22 yrs' },
      { name:'Dr. Naresh Gupta', av:'NG', rating:'4.7', fee:'₹1100', exp:'18 yrs' },
      { name:'Dr. Vidya Krishnan', av:'VK', rating:'4.8', fee:'₹1200', exp:'15 yrs' },
    ],
    'Gynaecologist': [
      { name:'Dr. Priya Nair', av:'PN', rating:'4.9', fee:'₹900', exp:'14 yrs' },
      { name:'Dr. Rekha Sharma', av:'RS', rating:'4.7', fee:'₹850', exp:'12 yrs' },
      { name:'Dr. Anjali Verma', av:'AV', rating:'4.6', fee:'₹900', exp:'10 yrs' },
    ],
  };

  const base = (typeof CITYHEALTH_CONFIG !== 'undefined' ? CITYHEALTH_CONFIG.SERVER_URL : '') || '';
  fetch(`${base}/api/doctors?specialty=${encodeURIComponent(specialty)}`)
    .then(r => r.ok ? r.json() : Promise.reject(new Error('doctor fetch failed')))
    .then(data => {
      if (requestId !== doctorListRequestSeq) return;
      const doctors = Array.isArray(data.doctors) ? data.doctors.filter(doc => !live || doc.id) : [];
      renderDoctorList(doctors, recommendedIdx);
    })
    .catch(() => {
      if (requestId !== doctorListRequestSeq) return;
      renderDoctorList(live ? [] : fallback[specialty] || [], recommendedIdx);
    });
}

/* ── Fetch actual slots for confirmed doctor from server ──── */
async function fetchDoctorSlots(doctorName, specialty, doctorId) {
  if (!doctorName && !specialty && !doctorId) return false;
  try {
    const base = (typeof CITYHEALTH_CONFIG !== 'undefined' ? CITYHEALTH_CONFIG.SERVER_URL : '') || '';
    const sp   = specialty || confirmedDoctor.spec || 'General Physician';
    const res = await fetch(bookingAgent ? base + '/api/directory' :
      `${base}/api/doctors?specialty=${encodeURIComponent(sp)}`);
    if (!res.ok) return false;
    const data = await res.json();
    const doctors = data.doctors || [];
    const name = (doctorName || confirmedDoctor.name || '').toLowerCase();
    const nameWithoutTitle = name.replace(/^dr\.?\s*/i, '').trim();
    const lastToken = nameWithoutTitle.split(/\s+/).filter(Boolean).pop() || '';
    const doc = bookingAgent
      ? doctors.find(entry => entry.id && (doctorId ? entry.id === doctorId : entry.name.toLowerCase() === name))
      : doctors.find(d => d.name.toLowerCase() === name)
          || doctors.find(d => d.name.toLowerCase().includes(nameWithoutTitle))
          || doctors.find(d => lastToken && d.name.toLowerCase().includes(lastToken))
          || doctors[0];
    if (bookingAgent && !doc) confirmedDoctor.id = null;
    if (doc && (bookingAgent || doc.slots)) {
      confirmedDoctor.name = doc.name;
      confirmedDoctor.id = doc.id;
      confirmedDoctor.spec = doc.specialty || sp;
      if (doc.slots) currentDoctorSlots = doc.slots;
      if (currentStep === 4) renderCalendar(currentDoctorSlots);
      return true;
    }
  } catch {}
  return false;
}

function renderDoctorList(doctors, recommendedIdx) {
  const list = document.getElementById('s3DocList');
  if (!list) return;
  list.innerHTML = '';
  currentRecommendedDoctor = doctors[recommendedIdx] ? { ...doctors[recommendedIdx], spec: currentDoctorListSpecialty } : null;
  doctors.forEach((doc, i) => {
    const isRec = i === recommendedIdx;
    const item = document.createElement('div');
    item.className = `doc-list-item${isRec ? ' is-recommended' : ''}`;
    const avatar = document.createElement('div');
    avatar.className = 'doc-list-av';
    avatar.textContent = doc.av || 'DR';
    const info = document.createElement('div');
    info.className = 'doc-list-info';
    const name = document.createElement('div');
    name.className = 'doc-list-name';
    name.textContent = doc.name;
    const meta = document.createElement('div');
    meta.className = 'doc-list-meta';
    for (const value of [doc.rating && '⭐ ' + doc.rating, doc.fee, doc.exp]) {
      if (!value) continue;
      const detail = document.createElement('span');
      detail.textContent = value;
      meta.append(detail);
    }
    info.append(name, meta);
    item.append(avatar, info);
    if (isRec) {
      const badge = document.createElement('span');
      badge.className = 'doc-rec-badge';
      badge.textContent = '✦ Recommended';
      item.append(badge);
    }
    list.appendChild(item);
  });
}

/* ── Legacy single-card helper (kept for keyword-based path) ── */
function populateDoctorCard(doc) {
  populateDoctorList(doc.spec || 'General Physician', 0);
}

/* ── Calendar widget (screen 4) ──────────────────────────── */
let selectedCalDay = null;
let selectedBookingDate;
let bookingTimeSync;
let liveDateRequest = 0;
let voiceReview = null;
let voiceReviewRequest = null;
let voiceConfirming = null;
let voiceConfirmationSpeech = null;
let confirmedVoiceAppointment = null;
let bookedByVoice = false;
let voiceUserTurns = 0;
let lastVoiceTurnId;
const slotRows = { morning: 's4MorningSlots', afternoon: 's4AfternoonSlots', evening: 's4EveningSlots' };
let currentDoctorSlots = { morning: ['10:00 AM','10:30 AM','11:00 AM'], evening: ['5:00 PM','5:30 PM'] };

function bookingZoneMatches(agent) {
  const zone = window.CityHealthTime.displayZone();
  return agent.bookingZone && new Intl.DateTimeFormat('en', { timeZone: agent.bookingZone }).resolvedOptions().timeZone ===
    new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
}

function currentBookingSignal(signal) {
  return !bookedByVoice && bookingAgent?.isConnected && !bookingTimeSync && bookingZoneMatches(bookingAgent) &&
    signal.availability_version === bookingAgent.availabilityVersion;
}

async function openLiveBookingProposal(signal) {
  const agent = bookingAgent;
  const isCurrent = () => bookingAgent === agent && currentBookingSignal(signal);
  if (!isCurrent() || voiceConfirming || voiceReviewRequest || voiceReview?.slotId === signal.slot_id) return;
  if (voiceReview) await discardVoiceReview();
  if (!isCurrent() || voiceConfirming || voiceReviewRequest) return;
  const request = agent.bookingReview(signal);
  voiceReviewRequest = request;
  try {
    const { proposal } = await request;
    if (!isCurrent()) {
      if (bookingAgent === agent) await agent.bookingDecline(proposal.id).catch(() => {});
      return;
    }
    voiceReview = { ...proposal, turnsAtReview: voiceUserTurns };
    confirmedDoctor = { id: proposal.doctorId, name: proposal.doctorName, spec: proposal.specialty };
    if (currentStep < 4) goToStep(4);
    renderCalendar(undefined, window.CityHealthTime.localDay(proposal.startsAt));
    renderVoiceDetails('voiceBookingReviewDetails', proposal, proposal.timeZone);
    document.getElementById('voiceBookingReviewStatus').textContent = 'Say “Confirm this appointment” or use the button.';
    document.getElementById('voiceBookingReviewPreferences').hidden = !proposal.notificationReadiness?.setupIncomplete;
    document.getElementById('voiceBookingConfirm').disabled = false;
    document.getElementById('voiceBookingChange').disabled = false;
    document.getElementById('voiceBookingReview').hidden = false;
  } catch {
    if (isCurrent()) {
      if (currentStep === 4) renderCalendar();
      showBookingBanner('The appointment review could not be prepared. Choose a current time.');
    }
  } finally {
    if (voiceReviewRequest === request) voiceReviewRequest = null;
  }
}

function renderVoiceDetails(id, appointment, timeZone, confirmed = false) {
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeZone }).format(appointment.startsAt);
  const time = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric', minute: '2-digit', timeZoneName: 'shortOffset', timeZone,
  }).format(appointment.startsAt);
  const fields = [
    ['Doctor', appointment.doctorName], ['Specialty', appointment.specialty], ['Consultation', 'Online consultation'],
    ['Date', date], ['Time', time], ['Time zone', timeZone], ['Status', confirmed ? 'Confirmed' : 'Awaiting confirmation'],
  ];
  if (confirmed) fields.unshift(['Booking ID', appointment.id]);
  document.getElementById(id).replaceChildren(...fields.flatMap(([label, value]) => {
    const term = document.createElement('dt');
    const details = document.createElement('dd');
    term.textContent = label;
    details.textContent = value;
    return [term, details];
  }));
}

async function discardVoiceReview() {
  const review = voiceReview;
  voiceReview = null;
  document.getElementById('voiceBookingReview').hidden = true;
  if (review && bookingAgent?.isConnected) await bookingAgent.bookingDecline(review.id).catch(() => {});
}

function voiceConfirmationCommand(text) {
  const words = text.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ');
  return words === 'confirm this appointment' ? words : undefined;
}

function confirmFromFinalTranscript(text, turnId) {
  const id = Number(turnId);
  const previous = Number(lastVoiceTurnId);
  if (turnId != null && (String(turnId) === String(lastVoiceTurnId) ||
      (Number.isSafeInteger(id) && Number.isSafeInteger(previous) && id < previous))) return false;
  if (turnId != null) lastVoiceTurnId = turnId;
  voiceUserTurns++;
  const command = voiceConfirmationCommand(text);
  if (!command || !voiceReview || voiceUserTurns <= voiceReview.turnsAtReview || voiceConfirming) return false;
  if (!currentBookingSignal({ availability_version: voiceReview.availabilityVersion })) return false;
  void confirmVoiceReview('voice', command);
  return true;
}

async function confirmVoiceReview(method, command) {
  const agent = bookingAgent;
  const review = voiceReview;
  if (!review || voiceConfirming || !currentBookingSignal({ availability_version: review.availabilityVersion })) return;
  document.getElementById('voiceBookingConfirm').disabled = true;
  document.getElementById('voiceBookingChange').disabled = true;
  document.getElementById('voiceBookingReviewStatus').textContent = 'Confirming your appointment…';
  const speech = { turn: null, ended: false };
  voiceConfirmationSpeech = speech;
  const confirming = agent.bookingConfirm(review.id, method, command);
  voiceConfirming = confirming;
  try {
    let result;
    try {
      result = await confirming;
    } catch (error) {
      if (error.status && error.status < 500) throw error;
      try { result = await agent.bookingReconcile(review.id); }
      catch {
        if (bookingAgent === agent) {
          document.getElementById('bookingOverlay').dataset.voiceMode = 'failed';
          await stopBookingAgent();
          showBookingBanner('The reservation status could not be checked. Check your appointments before trying again.');
        }
        return;
      }
      if (!result?.appointment) throw error;
    }
    window.dispatchEvent(new Event('cityhealth-appointments-changed'));
    if (!flowRunning || bookingAgent !== agent) return;
    const { appointment, announced, announcementPending, notifications } = result;
    if (appointment?.status !== 'scheduled' || !appointment.id) throw new Error('Unexpected booking result.');
    bookedByVoice = true;
    confirmedVoiceAppointment = appointment.id;
    document.getElementById('voiceBookingReview').hidden = true;
    goToStep(5);
    const card = document.getElementById('s5VoiceCard');
    renderVoiceDetails('voiceBookingResultDetails', appointment, review.timeZone, true);
    renderVoiceNotifications(notifications);
    card.hidden = false;
    void refreshVoiceNotifications(agent, review.id, appointment.id);
    if (!announced) setAgentText(5, 'Appointment confirmed. Your booking ID is ' + appointment.id + '.');
    void finishVoiceBooking(agent, announced || announcementPending, speech);
  } catch (error) {
    if (!flowRunning || bookingAgent !== agent) return;
    const context = error.bookingContext;
    if (context?.timeZone && Number.isSafeInteger(context.availabilityVersion)) agent.applyBookingTime(context);
    showBookingBanner(error.status === 409 ? 'That review expired or the time is unavailable. Choose a current time.' :
      'No reservation could be verified. Check your appointments before confirming another time.');
    if (currentStep === 4) renderCalendar();
  } finally {
    if (voiceConfirming === confirming) voiceConfirming = null;
    if (voiceReview === review) {
      voiceReview = null;
      document.getElementById('voiceBookingReview').hidden = true;
    }
  }
}

const voiceNotificationLabels = {
  queued: 'Queued', held_for_review: 'Queued for review', sending: 'Submitting', accepted: 'Provider accepted', sent: 'Sent', delivered: 'Delivered',
  read: 'Read', scheduled: 'Scheduled', dry_run: 'Dry-run', disabled: 'Provider or scheduler disabled',
  not_enabled: 'Not enabled', verification_required: 'Verification required', not_applicable: 'Not applicable',
  failed: 'Delivery failed', unknown: 'Delivery unverified', skipped: 'Skipped', expired: 'Window expired',
  obsolete: 'Not applicable', superseded: 'Replaced', suppressed: 'Suppressed', cancelled: 'Cancelled',
  template_pending: 'Awaiting template verification', template_unavailable: 'Approved template unavailable',
  provider_unavailable: 'Provider unavailable', starting: 'Starting', initiated: 'Call initiated', ringing: 'Ringing',
  answered: 'Answered', agent_active: 'Call in progress', stopping: 'Ending', completed: 'Completed',
  no_answer: 'No answer', busy: 'Busy',
};

function renderVoiceNotifications(notifications) {
  document.getElementById('voiceBookingPreferences').hidden = !notifications?.setupIncomplete;
  const list = document.getElementById('voiceBookingNotifications');
  list.replaceChildren();
  for (const [label, state] of [
    ['WhatsApp confirmation', notifications?.confirmation],
    ['AI confirmation call', notifications?.confirmationCall?.state],
    ['WhatsApp appointment reminder', notifications?.reminder.state],
    ['WhatsApp join reminder', notifications?.join.state],
    ['AI reminder call', notifications?.voice.state],
  ]) {
    const term = document.createElement('dt');
    term.textContent = label;
    const details = document.createElement('dd');
    details.textContent = voiceNotificationLabels[state] ?? 'Status unavailable';
    list.append(term, details);
  }
}

async function refreshVoiceNotifications(agent, proposalId, appointmentId) {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 6000));
    if (!flowRunning || confirmedVoiceAppointment !== appointmentId) return;
    try {
      const result = await agent.bookingResult(proposalId);
      if (flowRunning && confirmedVoiceAppointment === appointmentId) renderVoiceNotifications(result.notifications);
    } catch { /* Keep the last confirmed status when polling is unavailable. */ }
  }
}

async function finishVoiceBooking(agent, announced, speech) {
  await agent.setMicMuted(true).catch(() => {});
  const start = Date.now();
  let lastAudio = start;
  let heard = false;
  while (announced && bookingAgent === agent && agent.isConnected && Date.now() - start < 75000) {
    if (agent.remoteSpeechAudible) {
      lastAudio = Date.now();
      heard = true;
    }
    const quiet = Date.now() - lastAudio;
    if (!heard && Date.now() - start >= 15000) break;
    if (speech.ended && heard && quiet >= 1800) break;
    if (heard && Date.now() - start >= 30000 && quiet >= 5000) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (bookingAgent !== agent) return;
  document.getElementById('bookingOverlay').dataset.voiceMode = 'complete';
  await stopBookingAgent();
}

async function syncBookingTime() {
  const agent = bookingAgent;
  if (!agent?.isConnected || bookedByVoice || voiceConfirming || bookingTimeSync || (bookingZoneMatches(agent) &&
      agent.bookingLocalDate === window.CityHealthTime.localDay(Date.now()))) return;
  if (voiceReview) void discardVoiceReview();
  const task = (async () => {
    do {
      await agent.updateBookingTime(window.CityHealthTime.displayZone());
    } while (bookingAgent === agent && !bookingZoneMatches(agent));
    if (bookingAgent === agent) await agent.resumeBookingTime();
  })();
  bookingTimeSync = task;
  if (currentStep === 4) renderCalendar();
  try {
    await task;
  } catch {
    if (bookingAgent === agent) await agent.stop();
  } finally {
    if (bookingTimeSync === task) bookingTimeSync = null;
    if (bookingAgent === agent && currentStep === 4) renderCalendar();
    if (bookingAgent === agent && !bookingZoneMatches(agent)) void syncBookingTime();
  }
}

function renderCalendar(doctorSlots, requestedDate = selectedBookingDate) {
  if (doctorSlots) currentDoctorSlots = doctorSlots;
  const wrap = document.getElementById('s4CalDays');
  const monthEl = document.getElementById('s4CalMonth');
  if (!wrap) return;

  wrap.innerHTML = '';
  const live = Boolean(bookingAgent);
  const zoneField = document.getElementById('s4TimezoneField');
  zoneField.hidden = !live;
  if (live) window.CityHealthTime.fillSelect(document.getElementById('s4Timezone'));
  const today = live ? new Date((bookingAgent.bookingLocalDate || window.CityHealthTime.localDay(Date.now())) + 'T00:00:00Z') : new Date();
  const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

  if (monthEl) monthEl.textContent = live
    ? new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(today) + ' · ' + window.CityHealthTime.displayZone()
    : months[today.getMonth()] + ' ' + today.getFullYear();

  for (let i = 0; i <= 13; i++) {
    const d = new Date(today);
    if (live) d.setUTCDate(today.getUTCDate() + i);
    else d.setDate(today.getDate() + i);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cal-day';
    chip.dataset.offset = i;
    chip.innerHTML = `
      <span class="cal-day-name">${i === 0 ? 'Today' : days[live ? d.getUTCDay() : d.getDay()]}</span>
      <span class="cal-day-num">${live ? d.getUTCDate() : d.getDate()}</span>
      <span class="cal-day-mon">${months[live ? d.getUTCMonth() : d.getMonth()]}</span>
    `;
    chip.addEventListener('click', () => {
      if (voiceReview && selectedCalDay !== i) void discardVoiceReview();
      selectCalendarDay(i);
    });
    wrap.appendChild(chip);
  }
  const offset = live ? (Date.parse(requestedDate + 'T00:00:00Z') - today.getTime()) / 86400000 : 0;
  selectCalendarDay(Number.isInteger(offset) && offset >= 0 && offset <= 13 ? offset : 0);
}

function selectCalendarDay(offset) {
  selectedCalDay = offset;
  // Update chip highlights and scroll selected chip into view
  document.querySelectorAll('.cal-day').forEach(c => {
    const isSelected = parseInt(c.dataset.offset) === offset;
    c.classList.toggle('is-selected', isSelected);
    c.setAttribute('aria-pressed', String(isSelected));
    if (isSelected && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      c.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
  });
  // Live dates share the display zone and persisted slot identities with the reservation dialog.
  if (bookingAgent) {
    renderLiveSlots(offset);
    return;
  }
  renderSlots(currentDoctorSlots);
  // Store full date for confirmation card
  const dateLabel = offsetToDateLabel(offset);
  const d = new Date(); d.setDate(d.getDate() + offset);
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  confirmedDateTime.date = `${dateLabel} ${d.getFullYear()}`;
  const selEl = document.getElementById('s4SelectedText');
  if (selEl) selEl.textContent = `${dateLabel} — choose a time`;
}

let liveSlotRequest = 0;
async function renderLiveSlots(offset) {
  const agent = bookingAgent;
  const id = confirmedDoctor.id;
  const version = ++liveSlotRequest;
  const time = window.CityHealthTime;
  const at = new Date((agent.bookingLocalDate || time.localDay(Date.now())) + 'T00:00:00Z');
  at.setUTCDate(at.getUTCDate() + offset);
  const day = at.toISOString().slice(0, 10);
  selectedBookingDate = day;
  const output = document.getElementById('s4SelectedText');
  const rows = Object.fromEntries(Object.entries(slotRows).map(([period, row]) => [period, document.getElementById(row)]));
  for (const row of Object.values(rows)) {
    row.replaceChildren();
    row.parentElement.hidden = true;
  }
  if (bookingTimeSync || (agent?.isConnected && !bookingZoneMatches(agent))) {
    output.textContent = 'Updating the booking time zone…';
    return;
  }
  output.textContent = id ? 'Loading times for ' + day + ' · ' + time.displayZone() + '…' : 'Choose a doctor to see available times.';
  if (!id) return;
  try {
    const { slots, availabilityVersion } = await agent.bookingSlots(id, day);
    if (version !== liveSlotRequest || bookingAgent !== agent || id !== confirmedDoctor.id ||
        !currentBookingSignal({ availability_version: availabilityVersion })) return;
    for (const slot of slots) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'vf-slot';
      control.dataset.slotId = slot.id;
      control.textContent = slot.localTime + ' · UTC' + slot.utcOffset;
      control.addEventListener('click', () => openLiveBookingProposal({
        doctor_id: id, slot_id: slot.id, starts_at: slot.starts_at,
        availability_version: availabilityVersion,
      }));
      rows[slot.period].append(control);
      rows[slot.period].parentElement.hidden = false;
    }
    output.textContent = slots.length ? 'Choose an available time · ' + time.displayZone() : 'No slots available on this date.';
  } catch {
    if (version === liveSlotRequest && bookingAgent) output.textContent = 'Availability could not load.';
  }
}

function slotTimeToMinutes(timeText) {
  const match = String(timeText || '').trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2] || '0', 10);
  const meridiem = match[3].toUpperCase();

  if (meridiem === 'AM') {
    if (hours === 12) hours = 0;
  } else if (hours !== 12) {
    hours += 12;
  }

  return (hours * 60) + minutes;
}

function filterFutureSlotsForSelectedDay(times) {
  if (selectedCalDay !== 0) return times || [];

  const now = new Date();
  const nowMinutes = (now.getHours() * 60) + now.getMinutes();

  return (times || []).filter(timeText => {
    const slotMinutes = slotTimeToMinutes(timeText);
    // Keep unknown formats visible rather than accidentally hiding valid slots.
    return slotMinutes === null || slotMinutes > nowMinutes;
  });
}

function renderSlots(slots) {
  const renderRow = (id, times) => {
    const row = document.getElementById(id);
    if (!row) return;
    row.innerHTML = '';
    filterFutureSlotsForSelectedDay(times).forEach(t => {
      const el = document.createElement('div');
      el.className = 'vf-slot';
      el.dataset.time = t;
      el.textContent = t;
      row.appendChild(el);
    });
    row.parentElement.hidden = !row.childElementCount;
  };
  for (const [period, id] of Object.entries(slotRows)) renderRow(id, slots[period]);
}

/* ── updateSlotDate is now replaced by renderCalendar ────── */
function updateSlotDate() { renderCalendar(); }

/* ── Screen advancement driven by AGENT transcript keywords ── */

function normalizeSpecialtyFromText(text) {
  const lower = (text || '').toLowerCase();

  // IMPORTANT: return the exact keys used by the server DOCTOR_DB.
  // Returning display fragments such as "ENT" or "Cardiology" makes
  // /api/doctors?specialty=... miss the selected department and leaves the
  // right-side department card stuck on the previous value.
  if (lower.includes('orthopaedic') || lower.includes('orthopedic') || lower.includes('ortho')) return 'Orthopaedic';
  if (lower.includes('ent specialist') || lower.includes('ent') || lower.includes('ear') || lower.includes('nose') || lower.includes('throat')) return 'ENT Specialist';
  if (lower.includes('cardiology') || lower.includes('cardiologist') || lower.includes('heart')) return 'Cardiologist';
  if (lower.includes('dermatology') || lower.includes('dermatologist') || lower.includes('skin')) return 'Dermatologist';
  if (lower.includes('gynaecology') || lower.includes('gynecology') || lower.includes('gynaecologist') || lower.includes('gynecologist')) return 'Gynaecologist';
  if (lower.includes('general physician') || lower.includes('general medicine') || lower.includes('physician')) return 'General Physician';
  return '';
}

function specialtyFromDoctorName(name) {
  const lower = (name || '').toLowerCase();
  const doctorMap = {
    'anil kumar':'General Physician',
    'priya sharma':'General Physician',
    'rajan das':'General Physician',
    'sunita rao':'ENT Specialist',
    'vikram joshi':'ENT Specialist',
    'nandini pillai':'ENT Specialist',
    'meera iyer':'Dermatologist',
    'sanjay kapoor':'Dermatologist',
    'lakshmi suresh':'Dermatologist',
    'rajiv menon':'Orthopaedic',
    'amit bose':'Orthopaedic',
    'kavya rao':'Orthopaedic',
    'sunil mathur':'Orthopaedic',
    'priya nair':'Gynaecologist',
    'rekha sharma':'Gynaecologist',
    'anjali verma':'Gynaecologist',
    'suresh pillai':'Cardiologist',
    'naresh gupta':'Cardiologist',
    'vidya krishnan':'Cardiologist',
  };
  return Object.keys(doctorMap).find(k => lower.includes(k)) ? doctorMap[Object.keys(doctorMap).find(k => lower.includes(k))] : '';
}

function extractDoctorNameFromText(text) {
  const lower = (text || '').toLowerCase();
  const doctorNames = [
    'Dr. Anil Kumar', 'Dr. Priya Sharma', 'Dr. Rajan Das',
    'Dr. Sunita Rao', 'Dr. Vikram Joshi', 'Dr. Nandini Pillai',
    'Dr. Meera Iyer', 'Dr. Sanjay Kapoor', 'Dr. Lakshmi Suresh',
    'Dr. Rajiv Menon', 'Dr. Amit Bose', 'Dr. Kavya Rao', 'Dr. Sunil Mathur',
    'Dr. Priya Nair', 'Dr. Rekha Sharma', 'Dr. Anjali Verma',
    'Dr. Suresh Pillai', 'Dr. Naresh Gupta', 'Dr. Vidya Krishnan'
  ];
  return doctorNames.find(name => lower.includes(name.replace(/^Dr\.\s*/i, '').toLowerCase())) || '';
}

function handleAgentTranscript(agentText) {
  if (!flowRunning) return;
  captureAppointmentFromText(agentText);
  const lower = agentText.toLowerCase();
  const spokenSpecialty = normalizeSpecialtyFromText(agentText);
  if (spokenSpecialty && currentStep === 3) {
    const spokenDoctorSpecialty = specialtyFromDoctorName(agentText);
    const explicitDepartmentChange = /(recommend|suggest|department|specialist|doctor)/i.test(agentText);
    // Ignore stale specialty words during vague follow-up turns after the doctor
    // list is already on screen. Only change departments when a doctor name or a
    // clear recommendation/department change is spoken.
    if (spokenDoctorSpecialty || explicitDepartmentChange || !currentDoctorListSpecialty) {
      const nextSpecialty = spokenDoctorSpecialty || spokenSpecialty;
      populateDoctorList(nextSpecialty, 0);
      confirmedDoctor.spec = nextSpecialty;
    }
  }


  // On schedule screen: detect day name and update calendar, highlight confirmed slot
  if (currentStep === 4) {
    // Calendar day — detect from agent speech (e.g. "slots on Thursday", "for Sunday")
    const DAY_PATTERN = /\b(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i;
    const dayMatch = agentText.match(DAY_PATTERN);
    if (dayMatch) {
      const offset = dayNameToOffset(dayMatch[1].toLowerCase());
      selectCalendarDay(offset);
    }
    // Slot highlight
    const slotMatch = agentText.match(/\b(\d{1,2}:\d{2}\s*(?:AM|PM))\b/i);
    if (slotMatch) highlightSlot(slotMatch[1].toUpperCase().trim());
  }

  /* ── Transcript-based fallbacks — fire when _publish_message misses ──
     Primary path = ui-signal. stepLocked prevents double-firing.    */
  if (stepLocked) return;

  // Step 2 → 3: Agent recommends a doctor — only after user has described symptoms
  if (currentStep === 2 && lastUserText.trim() &&
      (lower.includes('recommend') ||
       lower.includes('highest-rated') ||
       lower.includes('department') && lower.includes('dr.') ||
       lower.includes('cardiology') || lower.includes('general physician') ||
       lower.includes('ent') || lower.includes('dermatolog') ||
       lower.includes('orthopaed') || lower.includes('gynaecolog') ||
       lower.includes('specialist') && lower.includes('₹'))) {
    stepLocked = true;
    // Detect specialty from the agent text
    const specialty = specialtyFromDoctorName(agentText) || normalizeSpecialtyFromText(agentText) || detectSpecialty(agentText);
    showSymptomTags(null, symptomMentionText || lastUserText);
    after(900, () => {
      populateDoctorList(specialty, 0);
      confirmedDoctor.spec = specialty;
      goToStep(3);
      setScreenState(3, 'speaking');
      startWave('s3Wave', true);
      stepLocked = false;
    });
    return;
  }

  // Step 3 → 4: Agent asks about scheduling / appointment date
  if (currentStep === 3 &&
      (lower.includes('appointment today') ||
       lower.includes('prefer a future date') ||
       lower.includes('looking for today') ||
       lower.includes('which date') ||
       lower.includes('what date') ||
       lower.includes('morning slots') ||
       lower.includes('evening slots') ||
       (lower.includes('slot') && lower.includes('available')))) {
    stepLocked = true;
    after(800, async () => {
      const spokenDoctor = extractDoctorNameFromText(agentText);
      if (spokenDoctor) {
        confirmedDoctor.name = spokenDoctor;
        confirmedDoctor.spec = specialtyFromDoctorName(spokenDoctor) || confirmedDoctor.spec || currentDoctorListSpecialty;
      }
      await fetchDoctorSlots(confirmedDoctor.name || spokenDoctor, confirmedDoctor.spec || currentDoctorListSpecialty);
      renderCalendar(currentDoctorSlots);
      goToStep(4); setScreenState(4,'speaking'); startWave('s4Wave', true);
      unlockAndRetry();
    });
    return;
  }

  // Step 3 or 4 -> 5: Agent confirms/acknowledges the selected booking slot.
  // Some live agent responses say "Perfect — I've noted tomorrow at nine thirty AM"
  // without the exact word "confirmed". Treat those as booking confirmation too,
  // otherwise the UI stays stuck on the Schedule step even though the slot is set.
  const hasTime = !!confirmedDateTime.time || /\b\d{1,2}(?::\d{2})?\s*(?:AM|PM)\b/i.test(agentText) ||
                  /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:[-\s]+(fifteen|quarter|thirty|half|forty[-\s]?five|twenty[-\s]?five|twenty|ten|forty|fifty))?\s*(?:AM|PM|a\.m\.|p\.m\.|in the morning|morning|afternoon|evening|night)\b/i.test(agentText);
  const hasDateCue = !!confirmedDateTime.date || /\b(today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday|jan|feb|mar|apr|may|jun|june|jul|july|aug|sep|oct|nov|dec)\b/i.test(agentText);
  const bookingAcknowledged = (
    lower.includes('you selected') ||
    lower.includes('appointment is confirmed') ||
    (lower.includes('your appointment') && lower.includes('confirmed')) ||
    lower.includes('i\'m confirming') ||
    lower.includes('sms and whatsapp') ||
    lower.includes('reminders 24 hours') ||
    (currentStep === 4 && hasTime && hasDateCue && (
      lower.includes('i\'ve noted') || lower.includes('i have noted') ||
      lower.includes('noted') || lower.includes('booked') ||
      lower.includes('scheduled') || lower.includes('reserved') ||
      (lower.includes('perfect') && lower.includes('for you'))
    ))
  );

  if (!bookingAgent?.isConnected && (currentStep === 3 || currentStep === 4) && bookingAcknowledged) {
    stepLocked = true;
    const detectedTime = normalizeAppointmentTime(agentText);
    if (detectedTime) confirmedDateTime.time = detectedTime;
    const dateM = agentText.match(/\b(june|july|aug|sep|oct|nov|dec|jan|feb|mar|apr|may)\s+(\d{1,2})\b/i);
    if (dateM) {
      const offset = dayNameToOffset(`${dateM[1]} ${dateM[2]}`);
      confirmedDateTime.date = offsetToDateLabel(offset) + ' ' + new Date().getFullYear();
    }
    after(700, () => {
      populateConfirmCard(); goToStep(5); runDbAnimation();
      unlockAndRetry();
    });
  }
}

/* ── Also advance on USER transcript (backup path) ─────────── */
function onUserTurnComplete(userText) {
  const cleaned = cleanPatientMention(userText);
  lastUserText = cleaned;
  if (currentStep === 2 && !symptomMentionText && looksLikeSymptomComplaint(cleaned)) {
    symptomMentionText = cleaned;
    // Keep the left patient card in sync as soon as the patient states symptoms.
    updatePatientCardSymptoms(symptomMentionText);
  }
}

/* ── Day name or specific date → calendar offset from today ── */
function dayNameToOffset(dayOrStr) {
  const s = (dayOrStr || '').toLowerCase().trim();
  if (!s) return 1;

  // Named shortcuts
  if (s === 'today')    return 0;
  if (s === 'tomorrow') return 1;

  // Specific date like "june 11", "11 june", "jun 11"
  const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
  const dateMatch = s.match(/(\d{1,2})\s*(?:st|nd|rd|th)?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i)
                 || s.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*(\d{1,2})/i);
  if (dateMatch) {
    let day, mon;
    if (/^\d/.test(dateMatch[1])) { day = parseInt(dateMatch[1]); mon = dateMatch[2]; }
    else                          { mon = dateMatch[1]; day = parseInt(dateMatch[2]); }
    const monthIdx = months.findIndex(m => mon.toLowerCase().startsWith(m));
    if (monthIdx !== -1) {
      const today = new Date(); today.setHours(0,0,0,0);
      const year  = today.getFullYear();
      const target = new Date(year, monthIdx, day);
      if (target < today) target.setFullYear(year + 1); // next year if past
      const diff = Math.round((target - today) / 86400000);
      return Math.max(0, diff);
    }
  }

  // Day name — find next occurrence
  const dayNames = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
  const targetDay = dayNames.findIndex(n => s.includes(n));
  if (targetDay === -1) return 1;

  const todayDay = new Date().getDay();
  let offset = targetDay - todayDay;
  if (offset <= 0) offset += 7;
  return offset;
}

/* ── Offset → human-readable date label ─────────────────── */
function offsetToDateLabel(offset) {
  const d = new Date(); d.setDate(d.getDate() + offset);
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  if (offset === 0) return `Today, ${d.getDate()} ${months[d.getMonth()]}`;
  if (offset === 1) return `Tomorrow, ${d.getDate()} ${months[d.getMonth()]}`;
  const days = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  return `${days[d.getDay()]}, ${d.getDate()} ${months[d.getMonth()]}`;
}

/* ── Track confirmed booking details for step 5 card ─────── */
let confirmedDoctor   = { id:null, name:'', spec:'', fee:'' };
let confirmedDateTime = { date:'', time:'' };

function normalizeAppointmentTime(text) {
  const raw = String(text || '').toLowerCase();

  // Numeric times: "9:30 AM", "9 AM"
  const direct = raw.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (direct) {
    const hh = String(parseInt(direct[1], 10));
    const mm = direct[2] || '00';
    return `${hh}:${mm.padStart(2, '0')} ${direct[3].toUpperCase()}`;
  }

  const wordMap = {
    one:1, two:2, three:3, four:4, five:5, six:6,
    seven:7, eight:8, nine:9, ten:10, eleven:11, twelve:12
  };
  const minuteMap = {
    zero:0, oh:0, o:0, fifteen:15, quarter:15, thirty:30, half:30, fortyfive:45, 'forty-five':45,
    ten:10, twenty:20, 'twenty-five':25, twentyfive:25, 'twenty five':25,
    forty:40, fifty:50
  };

  // Word times: "nine thirty AM", "nine-thirty in the morning", "nine o'clock AM".
  // This fixes the confirmation card showing 9:00 AM when the transcript says 9:30 AM.
  const word = raw.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:[-\s]+(fifteen|quarter|thirty|half|forty[-\s]?five|twenty[-\s]?five|twenty|ten|forty|fifty))?\s*(?:o'?clock)?(?:\s*(am|pm|a\.m\.|p\.m\.))?\b/);
  if (!word) return '';

  let hour = wordMap[word[1]];
  let minuteWord = (word[2] || '').replace(/\s+/g, '-');
  let minutes = 0;
  if (minuteWord) {
    const compact = minuteWord.replace(/-/g, '');
    minutes = minuteMap[minuteWord] ?? minuteMap[compact] ?? 0;
  }

  let period = (word[3] || '').replace(/\./g, '').toUpperCase();
  if (!period) {
    if (/\b(morning|am|a\.m\.)\b/.test(raw)) period = 'AM';
    else if (/\b(afternoon|evening|night|pm|p\.m\.)\b/.test(raw)) period = 'PM';
    else period = hour >= 8 && hour <= 11 ? 'AM' : 'PM';
  }
  return `${hour}:${String(minutes).padStart(2, '0')} ${period}`;
}

function captureAppointmentFromText(text) {
  const t = String(text || '');
  const doctor = extractDoctorNameFromText(t);
  const doctorSpec = doctor ? specialtyFromDoctorName(doctor) : '';
  if (doctor) {
    confirmedDoctor.name = doctor;
    // Doctor name is the most reliable source of specialty. Do not allow a
    // stale or conflicting specialty word from the transcript/context to
    // overwrite the selected doctor's actual department.
    confirmedDoctor.spec = doctorSpec || confirmedDoctor.spec || currentDoctorListSpecialty || normalizeSpecialtyFromText(t);
  }
  const spec = normalizeSpecialtyFromText(t);
  if (spec && !doctorSpec) confirmedDoctor.spec = spec;
  const time = normalizeAppointmentTime(t);
  if (time) confirmedDateTime.time = time;
  const lower = t.toLowerCase();
  if (lower.includes('today')) {
    confirmedDateTime.date = offsetToDateLabel(0) + ' ' + new Date().getFullYear();
  } else if (lower.includes('tomorrow')) {
    confirmedDateTime.date = offsetToDateLabel(1) + ' ' + new Date().getFullYear();
  } else {
    const dayMatch = lower.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
    if (dayMatch) confirmedDateTime.date = offsetToDateLabel(dayNameToOffset(dayMatch[1])) + ' ' + new Date().getFullYear();
  }
}


/* ── Map symptoms to specialty ───────────────────────────── */
function detectSpecialty(text) {
  const normalized = normalizeSpecialtyFromText(arguments[0]);
  if (normalized) return normalized;

  const t = (text || '').toLowerCase();
  // Check explicit department name mentions first (from agent transcripts)
  if (t.includes('cardiology') || t.includes('cardiologist'))        return 'Cardiologist';
  if (t.includes('dermatology') || t.includes('dermatologist'))      return 'Dermatologist';
  if (t.includes('ent') || t.includes('ear, nose'))                  return 'ENT Specialist';
  if (t.includes('orthopaed') || t.includes('orthopedic'))           return 'Orthopaedic';
  if (t.includes('gynaecolog') || t.includes('gynecolog'))           return 'Gynaecologist';
  if (t.includes('general physician') || t.includes('general medicine')) return 'General Physician';
  // Fall back to symptom matching
  if (t.match(/ear|throat|sinus|nasal|hoars|tonsil/))               return 'ENT Specialist';
  if (t.match(/skin|rash|itch|acne|eczema|hair\sloss/))             return 'Dermatologist';
  if (t.match(/joint|knee|back|shoulder|bone|fracture|arthritis/))  return 'Orthopaedic';
  if (t.match(/period|menstr|pcos|pelvic|pregnancy|women/))         return 'Gynaecologist';
  if (t.match(/chest|heart|palpitat|blood pressure|breathless/))    return 'Cardiologist';
  return 'General Physician';
}

/* ── Simple symptom keyword extractor ───────────────────── */
function extractSymptomKeywords(userText) {
  const keywords = ['fever','sore throat','body ache','body pain','headache','cough','fatigue',
                    'chest pain','ear pain','runny nose','nausea','vomiting'];
  const found = keywords.filter(k => userText.toLowerCase().includes(k));
  if (!found.length) return ['Symptoms reported'];
  return found.map(w => w.charAt(0).toUpperCase() + w.slice(1));
}

/* ── Booking-flow banner ─────────────────────────────────── */
function showBookingBanner(msg, type = 'error') {
  const main = document.querySelector('.bf-main');
  if (!main) return;
  let banner = document.getElementById('bookingBanner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'bookingBanner';
    banner.style.cssText =
      'position:sticky;top:0;z-index:50;padding:8px 20px;font-size:12px;font-weight:600;text-align:center;';
    main.prepend(banner);
  }
  banner.setAttribute('role', 'status');
  banner.textContent      = msg;
  banner.style.display    = 'block';
  banner.style.background = type === 'error' ? '#fee2e2' : type === 'success' ? '#dcfce7' : '#fef3c7';
  banner.style.color      = type === 'error' ? '#dc2626' : type === 'success' ? '#166534'  : '#92400e';
  return banner;
}

function startBookingDemo() {
  document.getElementById('bookingOverlay').dataset.voiceMode = 'demo';
  resetBookingScreens();
  goToStep(1);
  showBookingBanner('Demo mode. No appointment will be reserved.', 'warn');
  runDemoStep(1);
}

function offerBookingDemo() {
  bookingAgent = null;
  document.getElementById('bookingOverlay').dataset.voiceMode = 'failed';
  const banner = showBookingBanner('Live voice is unavailable. You can continue in demo mode.');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Start demo';
  button.addEventListener('click', startBookingDemo, { once: true });
  banner.append(' ', button);
}

/* ============================================================
   Mic button — live: toggle mute  /  demo: fast-forward
   ============================================================ */
function onStepMicClick(step) {
  const agent = bookingAgent;

  if (agent && agent.isConnected) {
    const muted = agent.isMicMuted;
    agent.setMicMuted(!muted);
    const btn  = document.getElementById(`s${step}MicBtn`);
    const hint = document.getElementById(`s${step}MicHint`);
    if (btn)  btn.classList.toggle('is-muted', !muted);
    if (hint) hint.textContent = muted ? 'Listening — speak now' : 'Mic muted — tap to unmute';
    return;
  }

  if (document.getElementById('bookingOverlay').dataset.voiceMode !== 'demo') return;
  // Demo fast-forward on listening state
  const pill = document.getElementById(`s${step}Pill`);
  if (!pill || !pill.classList.contains('is-listening')) return;
  clearAllTimers();
  let t = 0;
  const rest = (DEMO_SCRIPT[step] || []).filter(e =>
    ['user','think','action','agent','next'].includes(e.who)
  );
  rest.forEach(entry => {
    after(t, () => {
      switch (entry.who) {
        case 'user':   setUserText(step, entry.text); break;
        case 'think':  setScreenState(step, 'thinking'); break;
        case 'action': entry.fn && entry.fn(); break;
        case 'agent':  setAgentText(step, entry.text); setScreenState(step, 'speaking'); break;
        case 'next':
          if (step < 5) { goToStep(step + 1); runDemoStep(step + 1); }
          break;
      }
    });
    t += 700;
  });
}

/* ============================================================
   Open / close overlay
   ============================================================ */
let bookingOpener;
let bookingAttempt = 0;
async function openBookingFlow() {
  const overlay = document.getElementById('bookingOverlay');
  if (!overlay || flowRunning) return;

  flowRunning        = true;
  const attempt = ++bookingAttempt;
  overlay.dataset.voiceMode = 'connecting';
  document.getElementById('bookingBanner')?.remove();
  stepLocked         = false;
  lastUserText       = '';
  symptomMentionText = '';
  listeningStartTime = Date.now();

  CityHealthAgora.resumeAudioContext();
  const opener = document.activeElement;
  bookingOpener = document.getElementById('widgetCard')?.contains(opener) ?
    document.getElementById('fabBtn') : opener;
  const widgetStopped = closeWidget();
  overlay.inert = false;
  overlay.classList.add('is-open');
  overlay.setAttribute('aria-hidden', 'false');
  document.getElementById('bfClose').focus();
  document.body.style.overflow = 'hidden';

  // Reset all screens to clean state
  resetBookingScreens();
  goToStep(1);

  await Promise.all([CITYHEALTH_CONFIG._configReady, widgetStopped, bookingStop]);
  if (!flowRunning || attempt !== bookingAttempt) return;
  const patient = isLiveMode() && flowRunning ? await window.CityHealthAuth.patient() : null;
  if (!flowRunning || attempt !== bookingAttempt) return;
  if (patient) {
    populatePatientCard(patient, true);
    showProfileCard();
    goToStep(2);
    setAgentText(2, 'Connecting to voice agent…');
    if (await startBookingAgent() || !flowRunning || attempt !== bookingAttempt) return;
    offerBookingDemo();
    return;
  }
  startBookingDemo();
}

async function closeBookingFlow() {
  if (!flowRunning) return;
  flowRunning = false;
  clearAllTimers();
  stopAllWaves();

  const overlay = document.getElementById('bookingOverlay');
  if (!overlay) return;
  overlay.classList.remove('is-open');
  delete overlay.dataset.voiceMode;
  overlay.setAttribute('aria-hidden', 'true');
  overlay.inert = true;
  bookingOpener?.focus();
  bookingOpener = null;
  document.body.style.overflow = '';
  resetBookingScreens();
  await stopBookingAgent();
}

function resetBookingScreens() {
  voiceReview = null;
  voiceReviewRequest = null;
  voiceConfirming = null;
  bookedByVoice = false;
  voiceUserTurns = 0;
  lastVoiceTurnId = undefined;
  const reviewCard = document.getElementById('voiceBookingReview');
  const voiceCard = document.getElementById('s5VoiceCard');
  if (reviewCard) reviewCard.hidden = true;
  if (voiceCard) voiceCard.hidden = true;
  confirmedVoiceAppointment = null;
  voiceConfirmationSpeech = null;
  selectedBookingDate = undefined;
  symptomMentionText = '';
  lastUserText = '';
  liveSlotRequest++;
  confirmedDoctor = { id:null, name:'', spec:'', fee:'' };
  currentDoctorListSpecialty = '';
  currentRecommendedDoctor = null;

  window.CityHealthTranscriptHistory = [];
  document.getElementById('s1PatientAv').textContent = 'PT';
  document.getElementById('s1PatientName').textContent = 'Patient';
  document.getElementById('s1PatientId').textContent = '';
  document.getElementById('cPatient').textContent = '—';
  window.dispatchEvent(new CustomEvent('cityhealth-transcript-history-updated'));
  // Clear transcript flags and user texts
  [1,2,3,4,5].forEach(s => {
    setUserText(s, null, { log: false });
    const ab = document.getElementById(`s${s}AgentBubble`);
    const ub = document.getElementById(`s${s}UserText`);
    if (ab) { delete ab.dataset.hasTranscript; }
    if (ub) { delete ub.dataset.hasTranscript; }
  });

  // Hide context cards
  const s1c = document.getElementById('s1ContextCard');
  if (s1c) s1c.style.display = 'none';

  const s3v = document.getElementById('s1VerifyingCard');
  const s3p = document.getElementById('s1ProfileCard');
  if (s3v) s3v.style.display = 'none';
  if (s3p) s3p.style.display = 'none';

  // Reset DB animation
  const fill = document.getElementById('dbBarFill');
  if (fill) fill.style.width = '0%';
  ['dbStep1','dbStep2','dbStep3'].forEach((id, i) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.style.opacity = i === 0 ? '1' : '0.3';
    const ico = el.querySelector('i');
    if (ico) { ico.className = 'ti ti-loader-2 spin'; ico.style.color = ''; }
  });

  const db = document.getElementById('s5DbCard');
  const cn = document.getElementById('s5ConfirmCard');
  if (db) db.style.display = '';
  if (cn) cn.style.display = 'none';

  const s5row = document.getElementById('s5UserRow');
  if (s5row) s5row.style.visibility = 'hidden';

  // Reset slot highlight
  highlightSlot('10:30 AM');
}

/* ============================================================
   DOM ready
   ============================================================ */
document.addEventListener('DOMContentLoaded', () => {
  window.addEventListener('pagehide', () => {
    stopBookingAgent();
    window.cityHealthAgent?.stop();
  });

  window.addEventListener('cityhealth-time-zone', syncBookingTime);
  setInterval(syncBookingTime, 15000);
  document.getElementById('s4Timezone').addEventListener('change', event => window.CityHealthTime.setZone(event.target.value));

  /* Open triggers */
  ['navBookBtn','heroFindBtn','ctaFindBtn','ctaBookBtn','widgetBookBtn'].forEach(id => {
    document.getElementById(id)?.addEventListener('click', openBookingFlow);
  });
  document.querySelectorAll('[data-open-booking]').forEach(el =>
    el.addEventListener('click', openBookingFlow)
  );

  /* Close */
  document.getElementById('bfClose')?.addEventListener('click', closeBookingFlow);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
      const ov = document.getElementById('bookingOverlay');
      if (ov && ov.classList.contains('is-open')) closeBookingFlow();
    }
  });

  /* Done / Back to Home */
  document.getElementById('bfDoneBtn')?.addEventListener('click', closeBookingFlow);
  document.getElementById('voiceBookingView').addEventListener('click', async () => {
    const id = confirmedVoiceAppointment;
    if (!id) return;
    await closeBookingFlow();
    if (window.location.pathname === '/dashboard') {
      window.dispatchEvent(new CustomEvent('cityhealth-open-appointment', { detail: id }));
    } else {
      try { window.sessionStorage.setItem('cityhealth-view-booking', id); } catch {}
      window.location.assign('/dashboard');
    }
  });
  document.getElementById('voiceBookingDone').addEventListener('click', closeBookingFlow);
  document.getElementById('voiceBookingConfirm').addEventListener('click', () => confirmVoiceReview('button'));
  document.getElementById('voiceBookingChange').addEventListener('click', () => {
    void discardVoiceReview();
    showBookingBanner('Choose another time or tell HealthBook AI what you would like to change.', 'info');
  });

  /* Per-screen mic buttons */
  [1,2,3,4,5].forEach(s => {
    document.getElementById(`s${s}MicBtn`)?.addEventListener('click', () => onStepMicClick(s));
  });
});
