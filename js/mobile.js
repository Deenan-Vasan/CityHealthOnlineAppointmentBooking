'use strict';

window.CityHealthMobile = (() => {
  const get = id => document.getElementById(id);
  const auth = window.CityHealthAuth;
  const dialog = get('mobileAccountDialog');
  const start = get('mobileAccountStart');
  const verify = get('mobileAccountVerify');
  const status = get('mobileAccountStatus');
  const panel = get('mobileContactPanel');
  const feedback = get('mobileContactStatus');
  const openSignIn = get('mobileAccountSignIn');
  const mobileEdit = get('mobileEdit');
  const voiceLanguage = get('mobileVoiceLanguage');
  const whatsappButton = get('mobileWhatsAppConsent');
  const voiceButton = get('mobileVoiceConsent');
  const whatsappVerify = get('mobileWhatsAppVerify');
  const whatsappCode = get('mobileWhatsAppCode');
  const whatsappRefresh = get('mobileWhatsAppRefresh');
  const resend = get('mobileResend');
  const routes = { register: '/auth/register', recover: '/auth/recovery', contact: '/patients/me/contact' };
  const titles = { register: 'Create a patient account', recover: 'Reset your password', contact: 'Verify your account mobile' };
  let mode;
  let challengeId;
  let policies;
  let demo;
  let busy = false;
  let profile;
  let profileRevision = 0;
  let busyProfile = false;

  const errorText = error => error.feedback || 'The request could not be completed. Try again.';
  const value = (form, name) => form.elements[name].value;
  const checked = (form, name) => form.elements[name].checked;
  auth.request('/auth/mobile').then(config => {
    document.querySelector('[data-mobile-open="recover"]').hidden = !config.verificationAvailable;
  }).catch(() => {});

  async function open(action) {
    if (dialog.open) return;
    const signIn = get('cityhealthSignIn');
    if (signIn.open) {
      if (signIn.querySelector('button[type="submit"]').disabled) return;
      signIn.close();
    }
    mode = action;
    demo = false;
    challengeId = undefined;
    openSignIn.hidden = action === 'contact';
    start.reset();
    verify.reset();
    start.hidden = true;
    verify.hidden = true;
    for (const field of dialog.querySelectorAll('[data-mobile-field]')) {
      field.hidden = field.dataset.mobileField !== action;
      for (const input of field.querySelectorAll('input,select')) input.disabled = field.hidden;
    }
    get('mobileAccountTitle').textContent = titles[action];
    status.textContent = 'Checking verification availability…';
    dialog.showModal();
    try {
      const config = await auth.request('/auth/mobile');
      if (!dialog.open || mode !== action) return;
      if (!config.verificationAvailable && !config.demo) {
        status.textContent = 'Mobile verification is currently unavailable.';
        return;
      }
      demo = config.demo;
      if (demo && action === 'recover') {
        status.textContent = 'Password recovery is unavailable in this demo.';
        return;
      }
      for (const field of start.querySelectorAll('[data-mobile-legacy]')) {
        field.hidden = demo || action !== 'register';
        for (const input of field.querySelectorAll('input,select')) input.disabled = field.hidden;
      }
      if (demo && action === 'contact') get('mobileAccountTitle').textContent = 'Update your account mobile';
      start.querySelector('[type="submit"]').textContent = demo ?
        (action === 'register' ? 'Create account' : 'Save mobile number') : 'Request verification code';
      policies = { termsVersion: config.termsVersion, whatsappPolicy: config.whatsappPolicy, voicePolicy: config.voicePolicy };
      status.textContent = action === 'contact' ? 'Changing your number withdraws preferences for the previous destination.' :
        'Use a reserved test number, such as +1 202 555 0100, or a number authorized for this development instance.';
      start.hidden = false;
      start.querySelector('input:not(:disabled)').focus();
    } catch (error) { if (dialog.open && mode === action) status.textContent = errorText(error); }
  }

  function startBody() {
    const mobile = value(start, 'mobile').trim();
    if (mode === 'contact') return { mobile, currentPassword: value(start, 'currentPassword') };
    if (mode === 'recover') return { mobile };
    if (demo) return { mobile, name: value(start, 'name'), password: value(start, 'password'),
      confirmPassword: value(start, 'confirmPassword'), terms: checked(start, 'terms'), termsVersion: policies.termsVersion };
    const gender = value(start, 'gender');
    return { mobile, name: value(start, 'name'), ...(gender && { gender }), password: value(start, 'password'),
      confirmPassword: value(start, 'confirmPassword'), terms: checked(start, 'terms'), ...policies,
      whatsapp: checked(start, 'whatsapp'), voice: checked(start, 'voice') };
  }

  async function submit(operation) {
    if (busy) return;
    busy = true;
    const buttons = [...dialog.querySelectorAll('button')];
    buttons.forEach(button => { button.disabled = true; });
    try { await operation(); }
    catch (error) { status.textContent = errorText(error); }
    finally {
      buttons.forEach(button => { button.disabled = false; });
      busy = false;
    }
  }

  async function requestCode() {
    await submit(async () => {
      if (demo) {
        const body = startBody();
        if (mode === 'register') {
          await auth.request('/auth/register', body);
          try {
            await auth.request('/auth/login', { username: body.mobile, password: body.password });
            window.location.assign('/dashboard');
          } catch {
            start.reset();
            start.hidden = true;
            status.textContent = 'Your account is ready. Sign in with your mobile number and password.';
          }
        } else {
          await auth.request('/patients/me/contact/mobile', body);
          window.location.replace('/dashboard');
        }
        return;
      }
      const result = await auth.request(routes[mode] + '/start', startBody());
      challengeId = result.challengeId;
      start.hidden = true;
      verify.hidden = false;
      verify.elements.code.value = '';
      status.textContent = 'If verification is available for that number, a code is ready. It expires in ten minutes. Wait at least one minute to request another.';
      verify.elements.code.focus();
    });
  }

  start.addEventListener('submit', event => { event.preventDefault(); void requestCode(); });
  resend.addEventListener('click', requestCode);
  verify.addEventListener('submit', event => {
    event.preventDefault();
    void submit(async () => {
      const action = mode;
      const body = { challengeId, code: value(verify, 'code') };
      if (action === 'recover') {
        body.password = value(verify, 'password');
        body.confirmPassword = value(verify, 'confirmPassword');
      }
      await auth.request(routes[action] + '/verify', body);
      if (action === 'contact') {
        window.location.replace('/?signin=1');
        return;
      }
      start.reset();
      verify.reset();
      verify.hidden = true;
      status.textContent = action === 'register' ? 'Your account is ready. Sign in with your verified mobile number.' :
        'Your password was reset. Sign in with the new password.';
    });
  });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { start.reset(); verify.reset(); challengeId = undefined; });
  get('mobileAccountClose').addEventListener('click', () => dialog.close());
  openSignIn.addEventListener('click', () => { dialog.close(); void auth.signIn(false); });
  for (const button of document.querySelectorAll('[data-mobile-open]')) {
    button.addEventListener('click', () => { void open(button.dataset.mobileOpen); });
  }

  function render(data) {
    profile = data;
    get('mobileContactName').textContent = data.name;
    get('mobileProfileTimezone').textContent = window.CityHealthTime.displayZone();
    get('mobileContactIdentity').textContent = data.demo && data.registeredMobile && !data.mobileVerified ?
      'Registered mobile · ' + data.maskedMobile + ' · Ownership unverified' :
      data.mobileVerified ? (data.mockMobileVerification ? 'Mock-verified account mobile · ' : 'Verified account mobile · ') + data.maskedMobile :
      'No verified account mobile.';
    mobileEdit.textContent = data.demo ? (data.registeredMobile ? 'Change mobile number' : 'Add mobile number') :
      data.registeredMobile ? 'Change and verify mobile' : 'Add and verify mobile';
    mobileEdit.disabled = !data.demo && !data.canVerifyMobile;
    get('mobilePreferences').hidden = data.demo ? !data.registeredMobile : !data.mobileVerified;
    get('mobileWhatsAppState').textContent = data.demo ? [
      data.whatsappConsent ? 'WhatsApp consent saved.' : 'WhatsApp consent is off.',
      data.authorizedTestDestination && 'Authorized test destination.',
      data.whatsappVerified && 'WhatsApp number verified.',
      data.heldWhatsAppAuthorized ? 'Enabled for testing. Each message is held for operator approval.' : 'Live delivery disabled.',
    ].filter(Boolean).join(' ') : data.whatsappVerified ? 'WhatsApp number verified.' :
      data.whatsappConsent ? 'Consent saved. Separate WhatsApp verification is required for delivery.' : 'WhatsApp consent is off.';
    whatsappButton.textContent = data.whatsappConsent ? 'Withdraw WhatsApp consent' : 'Allow WhatsApp notifications';
    whatsappVerify.hidden = !data.whatsappConsent || data.whatsappVerified || !data.whatsappCanVerify;
    whatsappRefresh.hidden = whatsappVerify.hidden;
    if (whatsappVerify.hidden) clearWhatsAppCode();
    get('mobileVoiceState').textContent = (data.voiceConsent ? 'AI appointment call consent saved.' : 'AI appointment call consent is off.') +
      (data.demo ? (data.demoVoiceAuthorized ? ' Controlled PSTN window active.' : ' Live calling disabled.') : '');
    voiceLanguage.replaceChildren(...data.voiceLanguages.map(language => new Option(language, language)));
    voiceLanguage.value = data.voiceLanguage;
    voiceLanguage.disabled = data.voiceConsent;
    voiceButton.textContent = data.voiceConsent ? 'Withdraw AI call consent' : 'Allow AI confirmation and reminder calls';

    renderHistory(data);
  }

  function renderHistory(data) {
    const activity = get('mobileNotificationHistory');
    activity.replaceChildren();
    const history = [
      ...data.whatsappHistory.map(item => ({
        label: 'WhatsApp · ' + item.kind + ' · ' + (item.state === 'accepted' ? 'accepted by provider' : item.state) + ' · ' + item.bookingId,
        time: item.updatedAt, appointment: item.bookingId,
      })),
      ...data.whatsappReplies.map(item => ({ label: 'WhatsApp reply · ' + item.action, time: item.occurredAt,
        appointment: item.action === 'confirm' ? null : item.bookingId })),
      ...data.voiceHistory.map(item => ({ label: (item.kind === 'confirmation' ? 'AI confirmation call' : 'AI reminder call') +
        ' · ' + (item.outcome || item.status), time: item.updatedAt,
        appointment: ['requested_reschedule','requested_cancellation'].includes(item.outcome) ? item.bookingId : null,
        call: item.awaitingVerification ? item.id : null })),
    ];
    for (const item of history.sort((a, b) => b.time - a.time)) {
      const row = document.createElement('li');
      row.textContent = item.label.replaceAll('_', ' ') + ' · ' + window.CityHealthTime.format(item.time);
      if (item.appointment) row.append(' ', actionButton('Open appointment', () =>
        window.dispatchEvent(new CustomEvent('cityhealth-open-appointment', { detail: item.appointment }))));
      if (item.call) row.append(' ', actionButton('Confirm I’m on this call', async () => {
        try {
          await auth.request('/patients/me/voice-reminders/' + item.call + '/verify', {});
          await refresh();
          if (!panel.hidden) feedback.textContent = 'Call confirmed. Return to the phone conversation.';
        } catch (error) { if (!panel.hidden) feedback.textContent = errorText(error); }
      }));
      activity.append(row);
    }
    get('mobileNotificationActivity').hidden = !history.length;
  }

  function actionButton(label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-outline';
    button.textContent = label;
    button.addEventListener('click', action);
    return button;
  }

  function show(visible) {
    panel.hidden = !visible;
    if (visible) return;
    profileRevision++;
    profile = undefined;
    feedback.textContent = '';
    get('mobileContactName').textContent = '';
    get('mobileContactIdentity').textContent = '';
    get('mobileNotificationHistory').replaceChildren();
    get('mobilePreferences').hidden = true;
    clearWhatsAppCode();
  }

  async function refresh() {
    if (panel.hidden) return;
    const revision = ++profileRevision;
    try {
      const data = await auth.request('/patients/me/contact');
      if (revision !== profileRevision || panel.hidden) return;
      render(data);
      feedback.textContent = data.demo || data.canVerifyMobile ? '' : 'Mobile verification is currently unavailable.';
      return data;
    } catch (error) {
      if (revision === profileRevision && !panel.hidden) feedback.textContent = errorText(error);
    }
  }

  async function setConsent(channel) {
    if (!profile) return;
    const revision = ++profileRevision;
    whatsappButton.disabled = voiceButton.disabled = true;
    try {
      const body = channel === 'whatsapp' ? { optedIn: !profile.whatsappConsent, policy: profile.whatsappPolicy } :
        { optedIn: !profile.voiceConsent, policy: profile.voicePolicy, language: voiceLanguage.value };
      const data = await auth.request('/patients/me/contact/consent', { channel, ...body });
      if (revision === profileRevision && !panel.hidden) {
        render(data);
        feedback.textContent = body.optedIn ? 'Consent saved.' : 'Consent withdrawn.';
      }
    } catch (error) {
      if (revision === profileRevision && !panel.hidden) feedback.textContent = errorText(error);
    } finally { whatsappButton.disabled = voiceButton.disabled = false; }
  }

  async function refreshHistory() {
    if (panel.hidden || !profile || busyProfile) return;
    const revision = profileRevision;
    busyProfile = true;
    try {
      const update = await auth.request('/patients/me/contact');
      if (revision !== profileRevision || panel.hidden) return;
      if (update.whatsappConsent !== profile.whatsappConsent || update.whatsappVerified !== profile.whatsappVerified) {
        render(update);
      } else if (JSON.stringify(update.whatsappHistory) !== JSON.stringify(profile.whatsappHistory)) {
        profile = update;
        renderHistory(update);
      }
    } catch { /* Leave the last known delivery status visible. */ }
    finally { busyProfile = false; }
  }

  function clearWhatsAppCode() {
    whatsappCode.hidden = true;
    whatsappCode.querySelector('strong').textContent = '';
    whatsappCode.querySelector('a').removeAttribute('href');
  }

  whatsappButton.addEventListener('click', () => setConsent('whatsapp'));
  voiceButton.addEventListener('click', () => setConsent('voice'));
  get('mobilePasswordForm').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const status = get('mobilePasswordStatus');
    const button = form.querySelector('[type="submit"]');
    const newPassword = value(form, 'newPassword');
    if (newPassword !== value(form, 'confirmPassword')) {
      status.textContent = 'The new passwords must match.';
      return;
    }
    button.disabled = true;
    try {
      await auth.request('/auth/password', { currentPassword: value(form, 'currentPassword'), newPassword });
      window.location.replace('/dashboard');
    } catch (error) {
      status.textContent = errorText(error);
    } finally {
      form.reset();
      button.disabled = false;
    }
  });
  whatsappRefresh.addEventListener('click', refresh);
  whatsappVerify.addEventListener('click', async () => {
    const revision = profileRevision;
    try {
      const { code, link } = await auth.request('/patients/me/whatsapp/verification', {});
      if (revision !== profileRevision || panel.hidden) return;
      whatsappCode.querySelector('strong').textContent = code;
      whatsappCode.querySelector('a').href = link;
      whatsappCode.hidden = false;
    } catch (error) { if (revision === profileRevision && !panel.hidden) feedback.textContent = errorText(error); }
  });
  window.addEventListener('cityhealth-time-zone', () => {
    if (!panel.hidden && profile) render(profile);
  });
  return { show, refresh, refreshHistory };
})();
