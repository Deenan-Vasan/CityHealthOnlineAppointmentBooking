'use strict';

window.createConsultationScribe = function createConsultationScribe({ request, role, phase }) {
  const byId = id => document.getElementById(id);
  const panel = byId('scribePanel');
  const statusLine = byId('scribeStatus');
  const output = byId('scribeCaptions');
  const toggle = byId('scribeToggle');
  const consentButtons = [...panel.querySelectorAll('[data-decision]')];
  const stopButton = byId('scribeStop');
  const retryButton = byId('scribeRetry');
  const labels = { idle: 'Waiting for both participants to consent.',
    starting: 'Starting transcription…', running: 'Transcription is active.',
    recovering: 'Transcription is temporarily interrupted.',
    stopping: 'Transcription access ended. Waiting for Agora to confirm stop.',
    stopped: 'Transcription has stopped.', failed: 'Transcription could not start or was interrupted.' };
  const latest = new Map();
  let info;
  let access;
  let active = false;
  let busy = false;
  let updating = false;
  let sending = false;
  let pending = [];
  let timer;
  let notice = '';
  let show = false;
  let generation = 0;

  function render() {
    panel.hidden = !active || !info?.enabled;
    if (panel.hidden) {
      panel.open = false;
      output.replaceChildren();
      return;
    }
    byId('scribeRetention').textContent = 'Final transcripts are kept for up to ' + info.transcriptDays +
      ' days. The assigned doctor can review the transcript and draft. You can withdraw consent. ' +
      'The patient can see only the approved summary, which is kept for up to ' + info.summaryDays + ' days.';
    statusLine.textContent = notice || (info.decision === 'withdrawn' ? 'You withdrew consent.' :
      info.decision === 'declined' && !info.both ? 'You declined. The consultation can continue without transcription.' :
      info.status === 'running' && !info.publisherUid ? 'Transcription is unavailable now.' : labels[info.status]);
    for (const control of consentButtons) {
      control.hidden = control.dataset.decision === 'withdrawn' ? info.decision !== 'accepted' :
        info.decision === 'accepted' || info.decision === 'withdrawn';
      control.disabled = busy;
    }
    stopButton.hidden = role !== 'doctor' || !['starting', 'running', 'recovering'].includes(info.status);
    retryButton.hidden = !info.retry;
    stopButton.disabled = retryButton.disabled = busy;
    toggle.hidden = !info.publisherUid || typeof DecompressionStream === 'undefined';
    toggle.textContent = show ? 'Hide live captions' : 'Show live captions';
    toggle.setAttribute('aria-pressed', String(show));
    output.hidden = !show || !info.publisherUid;
    output.replaceChildren();
    if (!output.hidden) {
      for (const [speakerRole, item] of latest) {
        const line = document.createElement('p');
        line.textContent = speakerRole + (item.final ? ' · ' : ' (interim) · ') + item.text;
        output.append(line);
      }
    }
  }

  function update(next) {
    if (!next.publisherUid || info?.publisherUid !== next.publisherUid) {
      latest.clear();
      pending = [];
    }
    info = next;
    render();
  }

  async function refresh() {
    if (updating || busy || !active) return;
    const version = generation;
    updating = true;
    try {
      const next = await request('');
      if (active && version === generation && !busy) {
        notice = '';
        update(next);
      }
    } catch {
      if (active && version === generation && !busy) {
        notice = 'Scribe status is unavailable. The call can continue.';
        if (info) update({ ...info, publisherUid: null });
      }
    } finally {
      if (version === generation) updating = false;
    }
  }

  async function flush() {
    if (sending || busy || !active || !access || !info?.publisherUid || !pending.length) return;
    const version = generation;
    const publisherUid = info.publisherUid;
    const batch = pending.splice(0, 2);
    if (batch.join('').length > 7600) pending.unshift(batch.pop());
    sending = true;
    try {
      await request('/segments', { publisherUid, packets: batch, grant: access.grant });
    } catch (error) {
      if (active && version === generation && publisherUid === info?.publisherUid &&
          (!error.status || error.status === 429 || error.status >= 500)) {
        pending = batch.concat(pending).slice(0, 12);
      }
    } finally {
      if (version === generation) sending = false;
    }
  }

  async function act(path, decision) {
    if (busy || !active || !info || (path === '/consent' && !access)) return;
    busy = true;
    const version = ++generation;
    sending = updating = false;
    notice = '';
    if (decision === 'withdrawn' || path === '/stop') update({ ...info, publisherUid: null });
    render();
    try {
      const next = await request(path, path === '/consent' ? { decision, policy: info.policy, grant: access.grant } : {});
      if (active && version === generation && next) update(next);
    } catch {
      if (active && version === generation) {
        notice = 'Your choice could not be confirmed. Check the connection and try again.';
      }
    } finally {
      if (active && version === generation) {
        busy = false;
        render();
        if (!notice) refresh();
      }
    }
  }

  async function packet(sender, bytes, roomAccess) {
    if (!active || busy || !info?.publisherUid || sender !== info.publisherUid || bytes.byteLength > 3400) return;
    access = roomAccess;
    const version = generation;
    if (!show && role !== 'doctor') return;
    try {
      const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
      const chunks = [];
      let length = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > 24000) { await reader.cancel(); return; }
        chunks.push(value);
      }
      const { transcript } = JSON.parse(await new Blob(chunks).text());
      if (!active || busy || version !== generation || sender !== info.publisherUid || !Array.isArray(transcript?.results)) return;
      const speaker = transcript.uid === access.uid ? role :
        transcript.uid === access.peerUid ? (role === 'doctor' ? 'patient' : 'doctor') : null;
      if (!speaker) return;
      if (role === 'doctor' && transcript.results.some(item => item?.isFinal === true) && pending.length < 40) {
        pending.push(btoa(String.fromCharCode(...bytes)));
      }
      const parts = transcript.results.filter(item => typeof item?.text === 'string');
      const start = Math.max(...parts.map(item => Number(item.offset) || 0));
      const text = parts.map(item => item.text).join(' ').slice(0, 1000);
      const speakerName = speaker === 'patient' ? 'Patient' : 'Doctor';
      const final = parts.every(item => item.isFinal);
      const prior = latest.get(speakerName);
      if (text && (!prior || start > prior.start || (start === prior.start && (!prior.final || final)))) {
        latest.set(speakerName, { text, start, final });
        if (show) render();
      }
    } catch {
      // The RTC connection is independent of optional transcription packets.
    }
  }

  function setAccess(next) {
    if (next) access = next;
  }

  function sync() {
    const next = phase() === 'active';
    if (next === active) return;
    active = next;
    generation++;
    if (active) {
      for (const control of consentButtons) control.onclick = () => act('/consent', control.dataset.decision);
      stopButton.onclick = () => act('/stop');
      retryButton.onclick = () => act('/retry');
      toggle.onclick = () => { show = !show; render(); };
      refresh();
      let cycle = 0;
      timer = setInterval(() => {
        if (++cycle % 3 === 0 && info?.enabled !== false) refresh();
        flush();
      }, 1100);
    } else {
      clearInterval(timer);
      for (const control of [...consentButtons, stopButton, retryButton, toggle]) control.onclick = null;
      info = access = null;
      busy = sending = updating = show = false;
      notice = '';
      pending = [];
      latest.clear();
    }
    render();
  }

  return { sync, packet, setAccess, flush };
};
