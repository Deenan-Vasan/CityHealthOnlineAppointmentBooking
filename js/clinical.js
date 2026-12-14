'use strict';

window.CityHealthClinical = (() => {
  const dialog = document.getElementById('clinicalDialog');
  const content = document.getElementById('clinicalContent');
  const feedback = document.getElementById('clinicalFeedback');
  const title = document.getElementById('clinicalTitle');
  const labels = {
    chiefComplaint: 'Chief complaint', historyPresentIllness: 'History of present illness', symptoms: 'Relevant symptoms',
    pertinentHistory: 'Pertinent history', examination: 'Examination findings', assessment: 'Assessment',
    plan: 'Plan', followUp: 'Follow-up instructions', clarification: 'Items requiring physician clarification',
  };
  let current;

  function node(tag, text) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    return element;
  }

  function button(label, action) {
    const element = node('button', label);
    element.type = 'button';
    element.className = 'btn btn-outline';
    element.addEventListener('click', action);
    return element;
  }

  function fieldsView(fields) {
    const list = node('dl');
    list.className = 'clinical-fields';
    for (const [key, label] of Object.entries(labels)) list.append(node('dt', label), node('dd', fields[key]));
    return list;
  }

  function patientSummary(data) {
    const date = window.CityHealthTime.format(data.startsAt);
    const approved = window.CityHealthTime.format(data.approvedAt);
    const heading = data.doctor + ' · ' + date;
    content.append(node('p', heading), node('p', 'Approved ' + approved), fieldsView(data.fields),
      button('Download summary', () => {
        const text = ['CityHealth consultation summary', heading, 'Approved ' + approved,
          ...Object.entries(labels).map(([key, label]) => label + '\n' + data.fields[key])].join('\n\n');
        const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
        const link = node('a');
        link.href = url;
        link.download = 'CityHealth-consultation-summary.txt';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }));
  }

  function doctorDocumentation(view, data) {
    content.append(node('p', data.appointment.patientName + ' · ' + CityHealthTime.format(data.appointment.startsAt)));
    if (data.approval) content.append(node('p', 'Approved ' + CityHealthTime.format(data.approval.approvedAt)));
    const transcript = node('details');
    transcript.className = 'clinical-transcript';
    transcript.append(node('summary', 'Finalized transcript (' + data.transcript.length + ')'));
    transcript.append(node('p', 'The doctor’s browser relays these captions. Check wording, attribution, and possible gaps before relying on them.'));
    const segments = node('ol');
    for (const segment of data.transcript) {
      const speaker = segment.speakerRole === 'doctor' ? 'Doctor' : 'Patient';
      segments.append(node('li', speaker + ' · ' + segment.text));
    }
    transcript.append(segments);
    content.append(transcript);
    if (data.history.length) {
      const record = node('label', 'Revision history ');
      const selection = node('select');
      selection.setAttribute('aria-label', 'Revision history');
      for (const item of data.history) {
        const itemLabel = item.kind === 'ai' ? 'AI-generated draft' : 'Doctor revision';
        const option = node('option', 'Revision ' + item.revision + ' · ' + itemLabel + ' · ' + CityHealthTime.format(item.createdAt));
        option.value = item.revision;
        selection.append(option);
      }
      selection.value = data.selected.revision;
      selection.onchange = () => load(view, selection.value);
      record.append(selection);
      content.append(record);
    }
    const selected = data.selected;
    if (selected?.kind === 'ai') {
      content.append(node('p', 'AI-generated draft. Verify the evidence, correct transcription errors, and resolve flags before approval.'));
    }
    if (data.approval || (selected && selected.revision !== data.version)) {
      if (selected) content.append(fieldsView(selected.note.fields));
      return;
    }
    const form = node('form');
    form.className = 'clinical-form';
    const inputs = {};
    const flags = {};
    for (const [key, label] of Object.entries(labels)) {
      const group = node('div');
      const title = node('label', label);
      const area = node('textarea');
      area.maxLength = 900;
      area.rows = 2;
      area.value = selected?.note.fields[key] || 'Not documented';
      inputs[key] = area;
      title.append(area);
      const flagged = node('label', ' Flag for clarification');
      const check = node('input');
      check.type = 'checkbox';
      check.checked = Boolean(selected?.note.flags.includes(key));
      flags[key] = check;
      flagged.prepend(check);
      group.append(title, flagged);
      form.append(group);
    }
    const controls = node('div');
    controls.className = 'site-actions';
    if (data.transcript.length) controls.append(button(selected ? 'Regenerate AI draft' : 'Generate AI draft', async () => {
      if (selected && !window.confirm('Create a new AI draft? Saved revisions stay in the history.')) return;
      await change(view, '/generate', { version: data.version });
    }));
    const save = button('Save doctor revision', () => change(view, '/revisions', { version: data.version,
      note: Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value.trim() || 'Not documented'])),
      flags: Object.keys(flags).filter(key => flags[key].checked),
    }));
    controls.append(save);
    if (selected?.kind === 'doctor' && !selected.note.flags.length) {
      const approve = button('Approve summary', async () => {
        if (window.confirm('Share this saved revision with the patient as the final summary? Approval cannot be undone here.')) {
          await change(view, '/approve', { version: data.version, confirmed: true });
        }
      });
      const dirty = () => { approve.disabled = true; };
      form.addEventListener('input', dirty);
      controls.append(approve);
    }
    form.addEventListener('submit', event => event.preventDefault());
    form.append(controls);
    content.append(form);
  }

  async function request(view, suffix, body) {
    return CityHealthAuth.request('/appointments/' + encodeURIComponent(view.id) + view.endpoint + suffix, body);
  }

  async function change(view, action, data) {
    if (view.busy) return;
    view.busy = true;
    const controls = [...content.querySelectorAll('button')];
    const initial = controls.map(control => control.disabled);
    controls.forEach(control => { control.disabled = true; });
    feedback.textContent = action === '/generate' ? 'Generating draft…' : 'Saving…';
    try {
      await request(view, action, data);
      if (current !== view) return;
      await load(view);
      window.dispatchEvent(new Event('cityhealth-appointments-changed'));
    } catch (error) {
      if (current !== view) return;
      if (error.status === 409) feedback.textContent = 'The note or consent has changed. Reopen this view to refresh, or review the outstanding flags.';
      else if (action === '/generate') feedback.textContent = 'A draft couldn’t be generated. You can retry or write a doctor revision.';
      else feedback.textContent = 'Changes couldn’t be saved. Review the note and try again.';
      controls.forEach((control, index) => { control.disabled = initial[index]; });
    } finally { view.busy = false; }
  }

  async function load(view, revision) {
    const generation = ++view.generation;
    content.replaceChildren();
    feedback.textContent = 'Loading…';
    try {
      const data = await request(view, revision ? '?revision=' + encodeURIComponent(revision) : '');
      if (current !== view || generation !== view.generation) return;
      feedback.textContent = '';
      if (view.role === 'doctor') doctorDocumentation(view, data);
      else patientSummary(data);
    } catch {
      if (current === view && generation === view.generation) feedback.textContent = 'Clinical documentation is unavailable.';
    }
  }

  function open(appointment, role) {
    const view = { id: appointment.id, role, endpoint: role === 'doctor' ? '/documentation' : '/summary', generation: 0 };
    current = view;
    title.textContent = role === 'doctor' ? 'Consultation documentation' : 'Approved consultation summary';
    if (!dialog.open) dialog.showModal();
    load(view);
  }

  function close() {
    current = null;
    content.replaceChildren();
    feedback.textContent = '';
    if (dialog.open) dialog.close();
  }
  document.getElementById('clinicalClose').onclick = close;
  dialog.addEventListener('close', close);
  window.addEventListener('pagehide', close);
  window.addEventListener('cityhealth-session', event => { if (!event.detail) close(); });

  return { open };
})();
