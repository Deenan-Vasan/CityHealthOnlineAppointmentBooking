'use strict';

window.CityHealthAuth = (() => {
  const dialog = document.getElementById('cityhealthSignIn');
  const form = document.getElementById('cityhealthSignInForm');
  const feedback = document.getElementById('cityhealthSignInFeedback');
  const accountButton = document.getElementById('cityhealthAccount');
  const submitButton = form.querySelector('button[type="submit"]');
  let pendingSignIn;
  let displayedIdentity;
  let displayedUser = null;

  async function request(path, body, { keepalive = false } = {}) {
    const options = { credentials: 'same-origin', cache: 'no-store', keepalive };
    if (body !== undefined) {
      options.method = 'POST';
      options.headers = { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' };
      options.body = JSON.stringify(body);
    }
    const response = await fetch('/api' + path, options);
    if (!response.ok) {
      if (response.status === 401 && !['/auth/login', '/auth/password'].includes(path)) showAccount(null);
      const error = new Error('CityHealth request failed.');
      error.status = response.status;
      const payload = await response.json().catch(() => null);
      error.feedback = payload?.error;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }

  function showAccount(user) {
    accountButton.textContent = user ? 'Sign out' : 'Sign in';
    displayedUser = user;
    const identity = user ? user.id + ':' + user.role : null;
    if (displayedIdentity === identity) return;
    displayedIdentity = identity;
    window.dispatchEvent(new CustomEvent('cityhealth-session', { detail: user }));
  }

  async function currentUser() {
    try {
      const { user } = await request('/auth/session');
      showAccount(user);
      return user;
    } catch (error) {
      if (error.status !== 401) throw error;
      showAccount(null);
      return null;
    }
  }

  function signIn(patientOnly) {
    if (pendingSignIn) return pendingSignIn;
    pendingSignIn = new Promise(resolve => {
      form.reset();
      feedback.textContent = '';
      submitButton.disabled = false;
      dialog.querySelector('[data-auth-cancel]').textContent = patientOnly ? 'Continue without live voice' : 'Cancel';
      let user = null;
      const cancel = () => dialog.close();
      document.getElementById('cityhealthSignInCancel').onclick = cancel;
      form.onsubmit = async event => {
        event.preventDefault();
        submitButton.disabled = true;
        submitButton.textContent = 'Signing in…';
        feedback.textContent = '';
        // Keep the modal open while a login is in flight so the response cannot
        // set an authenticated cookie after the user dismissed the dialog.
        const preventCancel = event => event.preventDefault();
        dialog.addEventListener('cancel', preventCancel);
        const cancelButton = document.getElementById('cityhealthSignInCancel');
        cancelButton.disabled = true;
        try {
          ({ user } = await request('/auth/login', {
            username: form.elements.username.value.trim(),
            password: form.elements.password.value,
          }));
          showAccount(user);
          dialog.close();
        } catch (error) {
          feedback.textContent = error.status === 401 ? 'Invalid mobile number, username or password.' :
            error.status === 429 ? 'Too many attempts. Try again later.' : 'Sign-in is unavailable. Try again.';
        } finally {
          form.elements.password.value = '';
          submitButton.disabled = false;
          submitButton.textContent = 'Sign in';
          cancelButton.disabled = false;
          dialog.removeEventListener('cancel', preventCancel);
        }
      };
      dialog.addEventListener('close', () => {
        pendingSignIn = null;
        resolve(user);
      }, { once: true });
      dialog.showModal();
    });
    return pendingSignIn;
  }

  async function ensureUser() { return await currentUser() || await signIn(false); }

  async function patient() {
    try {
      const current = await currentUser();
      const user = current || await signIn(true);
      if (user?.role !== 'patient') return null;
      return (await request('/patients/me')).patient;
    } catch {
      return null;
    }
  }

  accountButton.addEventListener('click', async () => {
    try {
      if (await currentUser()) {
        window.CityHealthConsultation?.close();
        window.CityHealthAppointments?.close();
        // Close both voice experiences before revoking the session.
        await Promise.allSettled([window.cityHealthAgent?.stop(), window.closeBookingFlow?.()]);
        await request('/auth/logout', {});
        document.getElementById('s1ProfileCard').style.display = 'none';
        document.getElementById('s1PatientAv').textContent = 'PT';
        document.getElementById('s1PatientName').textContent = 'Patient';
        document.getElementById('s1PatientId').textContent = '';
        showAccount(null);
        if (['/dashboard','/admin/voice-reminders','/admin/reminders'].includes(window.location.pathname)) window.location.replace('/');
      } else {
        await signIn(false);
      }
    } catch {
      document.getElementById('cityhealthAccountStatus').textContent = 'Account service unavailable. Try again.';
    }
  });
  currentUser().catch(() => {});

  return { patient, signIn, ensureUser, request, currentUser, displayedUser: () => displayedUser };
})();
