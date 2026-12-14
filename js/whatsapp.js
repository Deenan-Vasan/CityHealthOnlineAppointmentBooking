'use strict';

window.CityHealthWhatsApp = (() => {
  const byId = id => document.getElementById(id);
  const panel = byId('dashboardWhatsApp');
  const form = byId('whatsAppConsent');
  const status = byId('whatsAppStatus');
  const feedback = byId('whatsAppFeedback');
  const items = byId('whatsAppHistory');
  const replies = byId('whatsAppReplies');
  const challenge = byId('whatsAppChallenge');
  const link = byId('whatsAppVerificationLink');
  const withdraw = byId('whatsAppWithdraw');
  const verify = byId('whatsAppVerify');
  const labels = { confirmation: 'Booking confirmation', reminder: 'Appointment reminder', join: 'Consultation reminder',
    rescheduled: 'Appointment rescheduled', cancelled: 'Appointment cancelled', summary: 'Summary available', followup: 'Follow-up reminder' };
  const states = { queued: 'Queued', sending: 'Sending', accepted: 'Accepted by Vobiz', sent: 'Sent', delivered: 'Delivered',
    read: 'Read', failed: 'Failed', unknown: 'Outcome unknown', skipped: 'Skipped', superseded: 'Replaced',
    dry_run: 'Dry run · no message sent' };
  const replyLabels = { confirm: 'Attendance reply recorded', reschedule: 'Reschedule requested', cancel: 'Cancellation requested' };
  let current;
  let visible = false;
  let sequence = 0;

  const request = (path = '', body) => window.CityHealthAuth.request('/patients/me/whatsapp' + path, body);

  function textItem(list, value) {
    const li = document.createElement('li');
    li.textContent = value;
    list.append(li);
    return li;
  }

  function clearChallenge() {
    challenge.hidden = true;
    link.removeAttribute('href');
    byId('whatsAppVerificationCode').textContent = '';
  }

  function render(data) {
    if (!visible) return;
    current = data;
    form.hidden = !data.enabled;
    const active = data.state === 'verified' || data.state === 'pending';
    withdraw.hidden = !active;
    verify.hidden = !data.enabled || data.state !== 'pending' || !data.canVerify;
    if (verify.hidden) clearChallenge();
    status.textContent = !data.enabled ? 'WhatsApp notifications are unavailable.' :
      data.state === 'verified' ? 'Number verified · ' + data.maskedNumber :
        data.state === 'pending' ? 'Verification pending · ' + data.maskedNumber :
          'WhatsApp notifications are off.';
    if (data.enabled && data.dryRun) status.textContent += ' Dry-run mode.';
    items.replaceChildren();
    if (!data.messages.length) textItem(items, 'No notification activity.');
    for (const item of data.messages) {
      textItem(items, labels[item.kind] + ' · ' + states[item.state] + ' · ' + window.CityHealthTime.format(item.updatedAt));
    }
    replies.replaceChildren();
    for (const reply of data.replies) {
      const item = textItem(replies, replyLabels[reply.action] + ' · ' + reply.bookingId + '. ');
      if (reply.action === 'confirm') continue;
      const button = document.createElement('button');
      button.className = 'btn btn-outline';
      button.type = 'button';
      button.textContent = 'Open appointment';
      button.onclick = () => window.dispatchEvent(new CustomEvent('cityhealth-open-appointment', { detail: reply.bookingId }));
      item.append(button);
    }
    replies.hidden = !data.replies.length;
  }

  async function refresh() {
    if (!visible) return;
    const active = ++sequence;
    try {
      const data = await request();
      if (visible && active === sequence) render(data);
    } catch {
      if (visible && active === sequence) feedback.textContent = 'Notification preferences could not load.';
    }
  }

  function show(isPatient) {
    visible = isPatient;
    panel.hidden = !visible;
    if (visible) refresh();
    else {
      sequence++;
      current = undefined;
      form.reset();
      status.textContent = feedback.textContent = '';
      items.replaceChildren();
      replies.replaceChildren();
      clearChallenge();
    }
  }

  async function change(action, body, message, handler = render) {
    if (!visible || !current) return;
    const active = ++sequence;
    const controls = [...panel.querySelectorAll('button')];
    controls.forEach(button => { button.disabled = true; });
    feedback.textContent = '';
    try {
      const result = await request(action, body);
      if (visible && active === sequence) {
        handler(result);
        feedback.textContent = message;
      }
    } catch (error) {
      if (visible && active === sequence) feedback.textContent = error.status === 400 ? 'Check the number and consent choice.' :
        'The request could not be confirmed. Refresh and try again.';
    } finally { controls.forEach(button => { button.disabled = false; }); }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (!current?.enabled || !form.elements.optedIn.checked) return;
    clearChallenge();
    change('', { number: form.elements.number.value.trim(), policy: current.policy, optedIn: true }, 'Preference saved.', result => {
      form.reset();
      render(result);
    });
  };
  withdraw.onclick = () => {
    clearChallenge();
    change('', { optedIn: false }, 'Consent withdrawn.', result => { form.reset(); render(result); });
  };
  verify.onclick = () => change('/verification', {}, 'Send the verification message from your saved WhatsApp number.', data => {
    if (typeof data.link === 'string' && data.link.startsWith('https://wa.me/')) {
      link.href = data.link;
      byId('whatsAppVerificationCode').textContent = data.code;
      challenge.hidden = false;
    }
  });
  byId('whatsAppRefresh').onclick = refresh;
  window.addEventListener('cityhealth-session', event => { if (!event.detail) show(false); });
  window.addEventListener('pagehide', () => show(false));
  return { show };
})();
