'use strict';

const assert = require('node:assert/strict');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const { seedSynthetic } = require('./seed-synthetic');
const { password } = require('./phase5-fixture');
const { reminderFixture, hour, minute } = require('./phase8-fixture');

async function run() {
  const { chromium } = require(process.env.CITYHEALTH_PLAYWRIGHT || 'playwright-core');
  const evidence = resolve(process.env.CITYHEALTH_PHASE9_EVIDENCE || '/tmp/cityhealth-phase9-evidence');
  await mkdir(evidence, { recursive: true, mode: 0o700 });
  let f = await reminderFixture(null, { leadMs: 9 * minute });
  let browser, seedDirectory;
  const messages = [];
  try {
    await f.ready();
    await f.request('/admin/accounts', f.cookies.administrator, {
      username: 'p-browser', password, displayName: 'Synthetic browser patient', role: 'patient',
    }, 201);
    await f.request('/admin/accounts', f.cookies.otherPatient, {
      username: 'p-forbidden', password, displayName: 'Synthetic denied account', role: 'patient',
    }, 403);
    await f.request('/admin/accounts', f.cookies.administrator, {
      username: 'd-browser', password, displayName: 'Synthetic ENT', role: 'doctor', specialty: 'ent',
    }, 201);
    const slotStart = f.appointment.startsAt + 24 * hour;
    f.store.appointments.addSlots(null, f.actors.doctor, [slotStart, slotStart + hour, slotStart + 2 * hour]);
    browser = await chromium.launch({ executablePath: process.env.CITYHEALTH_CHROME, headless: true });
    const desktop = await open({ width: 1440, height: 900 });
    const tablet = await open({ width: 820, height: 1180 });
    const mobile = await open({ width: 390, height: 844 });

    for (const [key, page] of [['desktop', desktop], ['tablet', tablet], ['mobile', mobile]]) {
      await page.goto(f.origin);
      await page.locator('#heroTitle').waitFor();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, key + ' horizontal overflow');
      await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Find doctors' }).click();
      await page.waitForURL('**/#find-doctors');
      await page.locator('#directoryDoctors').getByText('Synthetic ENT').waitFor();
      await page.locator('#directoryFilter').selectOption('ent');
      await page.waitForFunction(() => document.querySelectorAll('#directoryDoctors article').length === 1);
      await page.locator('#directoryDoctors').getByText('Synthetic ENT').waitFor();
      await capture(page, 'home-' + key);
      await page.locator('#directoryDoctors').getByRole('button', { name: 'View availability' }).click();
      await page.locator('#directoryDialog').getByText('Synthetic ENT').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('#directoryDialog').waitFor({ state: 'hidden' });
    }
    messages.push('B01 PASS desktop, tablet and mobile homepage, navigation, specialty filter and doctor availability');

    await login(tablet, 'p-browser');
    await tablet.locator('#appointmentsButton').click();
    await tablet.waitForURL('**/dashboard');
    await tablet.waitForFunction(() => document.querySelector('#dashboardMrn').textContent.length > 0);
    const own = await tablet.request.get(f.origin + '/api/patients/me/record');
    assert.equal(own.status(), 200);
    assert.equal(await tablet.locator('#dashboardMrn').textContent(), (await own.json()).patient.mrn);
    assert.equal((await tablet.request.get(f.origin + '/api' + f.base)).status(), 404);
    assert.equal(await tablet.getByRole('button', { name: 'Join consultation' }).count(), 0);
    await logout(tablet);
    messages.push('B02 PASS administrator provisioning API, patient UI login/logout, MRN and unrelated booking denial');

    await login(desktop, f.actors.patient);
    await desktop.locator('#manualBookingButton').click();
    await book(desktop, slotStart, 'Confirm booking', async () => {
      assert.equal((await fetchBookings(desktop)).length, 1, 'Review must not book a slot');
      await capture(desktop, 'booking-review');
    });
    const bookings = await fetchBookings(desktop);
    const booked = bookings.find(item => item.startsAt === slotStart);
    assert.ok(booked);
    await desktop.locator('#appointmentsButton').click();
    await desktop.waitForURL('**/dashboard');
    await desktop.locator('#dashboardTimezone').selectOption('America/New_York');
    const original = desktop.locator('#dashboardUpcoming article').filter({ hasText: booked.id });
    await original.getByText(/GMT-4/).waitFor();
    await original.getByRole('button', { name: 'View details' }).click();
    const details = desktop.locator('#appointmentDetails');
    await details.getByText('Join window opens', { exact: true }).waitFor();
    assert.equal(await details.getByRole('button', { name: 'Join consultation' }).count(), 0);
    await details.getByRole('button', { name: 'Reschedule' }).click();
    await book(desktop, slotStart + hour, 'Confirm reschedule');
    assert.equal((await fetchBookings(desktop)).find(item => item.id === booked.id).startsAt, slotStart + hour);
    await original.getByRole('button', { name: 'View details' }).click();
    await details.getByRole('button', { name: 'Cancel appointment' }).click();
    await details.getByRole('button', { name: 'Confirm cancellation' }).click();
    await details.getByText('Appointment cancelled.', { exact: true }).waitFor();
    await desktop.locator('#appointmentDetailsClose').click();
    await desktop.locator('#dashboardPast article').filter({ hasText: booked.id }).waitFor();
    messages.push('B03 PASS explicit booking commit, time-zone conversion, closed join window, reschedule and cancellation history');

    f.moveTo(f.appointment.startsAt - minute);
    for (const page of [desktop, tablet, mobile]) await page.clock.setFixedTime(new Date(f.clock()));
    await f.join('patient');
    await f.join('doctor');
    await f.complete();
    await desktop.reload();
    const completed = desktop.locator('#dashboardPast article').filter({ hasText: f.appointment.id });
    await completed.getByRole('button', { name: 'View details' }).click();
    await details.getByRole('button', { name: 'Book follow-up' }).click();
    await book(desktop, slotStart + 2 * hour, 'Confirm booking');
    assert.ok((await fetchBookings(desktop)).some(item => item.followUpFor === f.appointment.id));
    await desktop.locator('#dashboardWhatsApp').getByRole('heading').waitFor();
    await desktop.locator('#voiceReminderPanel').getByRole('heading').waitFor();
    await desktop.getByRole('heading', { name: 'Reminder schedule and attendance' }).waitFor();
    await capture(desktop, 'patient-dashboard');
    await logout(desktop);
    messages.push('B04 PASS owned follow-up confirmation and patient preference and schedule panels');

    await login(mobile, f.actors.doctor);
    await mobile.locator('#appointmentsButton').click();
    await mobile.waitForURL('**/dashboard');
    await mobile.locator('#dashboardContent').waitFor();
    await mobile.getByRole('heading', { name: 'Today’s appointments' }).waitFor();
    assert.equal((await mobile.request.get(f.origin + '/api/patients/me/record')).status(), 403);
    assert.equal(await mobile.locator('#dashboardProfile').isVisible(), false);
    await capture(mobile, 'doctor-dashboard');
    await logout(mobile);
    messages.push('B05 PASS doctor UI login/logout, dashboard and patient profile denial');

    await login(tablet, f.actors.administrator);
    await tablet.locator('#appointmentsButton').click();
    await tablet.waitForURL('**/admin/reminders');
    await tablet.getByRole('heading', { name: 'Reminder scheduler' }).waitFor();
    await tablet.getByRole('button', { name: 'Verify dry run' }).click();
    await tablet.getByText(/Dry-run preview/).waitFor();
    assert.equal((await tablet.request.get(f.origin + '/api/patients/me/record')).status(), 403);
    await capture(tablet, 'administrator-scheduler');
    assert.equal(f.sends.length, 0);
    assert.equal(f.calls.length, 0);
    messages.push('B06 PASS administrator scheduler navigation and preview, no clinical access or provider delivery');
    const fallback = await browser.newContext({ javaScriptEnabled: false });
    await fallback.route('**/*', route => new URL(route.request().url()).origin === f.origin ? route.continue() : route.abort());
    const fallbackPage = await fallback.newPage();
    await fallbackPage.goto(f.origin);
    await fallbackPage.locator('#cityhealthSignIn').evaluate(element => element.showModal());
    const signIn = fallbackPage.locator('#cityhealthSignIn');
    await signIn.getByLabel('Username').fill('synthetic-form-check');
    await signIn.getByLabel('Password').fill('synthetic browser fallback');
    const submission = fallbackPage.waitForRequest(request => request.isNavigationRequest() && request.method() === 'POST');
    await signIn.getByRole('button', { name: 'Sign in' }).click();
    assert.equal(new URL((await submission).url()).search, '');
    messages.push('B07 PASS native sign-in submission kept synthetic credentials out of the URL');

    await f.close();
    f = await reminderFixture(null, { leadMs: 9 * minute });
    const specialtyPage = await open({ width: 1440, height: 900 });
    await login(specialtyPage, f.actors.patient);
    await specialtyPage.locator('#manualBookingButton').click();
    const booking = specialtyPage.locator('#manualBooking');
    await booking.getByLabel('Specialty').selectOption('orthopaedics');
    await booking.getByText('No doctors are available for this specialty. Choose another specialty.').waitFor();
    assert.equal(await booking.locator('select[name=doctor]').isDisabled(), true);
    await booking.getByLabel('Specialty').selectOption('general');
    await booking.locator('select[name=doctor]').selectOption(f.actors.doctor);
    await booking.getByLabel('Appointment date').fill('2030-05-01');
    await booking.getByText(/No appointment times are available for this doctor on this date/).waitFor();
    assert.equal(await booking.getByRole('button', { name: 'Review appointment' }).isDisabled(), true);
    await booking.getByRole('button', { name: 'Close' }).click();

    seedDirectory = await mkdtemp(join(tmpdir(), 'cityhealth-browser-seed-'));
    await seedSynthetic(f.store, join(seedDirectory, 'synthetic.sqlite'),
      ['Synthetic seeded patient only', 'Synthetic seeded original doctor'], f.clock);
    const specialties = f.store.appointments.specialties();
    for (const [index, { id }] of specialties.entries()) {
      await specialtyPage.locator('#directoryFilter').selectOption(id);
      const publicCards = specialtyPage.locator('#directoryDoctors article');
      await publicCards.getByText('Synthetic ' + specialties[index].name + ' 2', { exact: true }).waitFor();
      const provider = 'synthetic-doctor-' + id + '-1';
      const slotTime = Date.UTC(2030, 3, 4 + index, 8);
      await specialtyPage.locator('#manualBookingButton').click();
      await booking.getByLabel('Specialty').selectOption(id);
      const doctorIds = await booking.locator('select[name=doctor] option').evaluateAll(options =>
        options.map(option => option.value).filter(Boolean));
      const expectedIds = f.store.appointments.doctors(id).map(doctor => doctor.id);
      assert.deepEqual(doctorIds, expectedIds);
      assert.ok(doctorIds.includes(provider) && doctorIds.includes('synthetic-doctor-' + id + '-2'));
      await booking.locator('select[name=doctor]').selectOption(provider);
      await book(specialtyPage, slotTime, 'Confirm booking', undefined, provider);
      assert.ok((await fetchBookings(specialtyPage)).some(item => item.doctorId === provider && item.startsAt === slotTime));
    }
    messages.push('B08 PASS booking empty states, specialty filtering and confirmed bookings for all ' + specialties.length + ' specialties');
    process.stdout.write(messages.join('\n') + '\n');

    async function open(viewport) {
      const context = await browser.newContext({ viewport, timezoneId: 'UTC' });
      await context.route('**/*', route => new URL(route.request().url()).origin === f.origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.clock.setFixedTime(new Date(f.clock()));
      return page;
    }
    async function capture(page, label) {
      await page.screenshot({ path: join(evidence, label + '.png'),
        mask: [page.locator('#dashboardMrn'), page.locator('#dashboardProfile input')] });
    }
    async function login(page, username) {
      await page.goto(f.origin);
      await page.locator('#cityhealthAccount').click();
      const signIn = page.locator('#cityhealthSignIn');
      await signIn.getByLabel('Username').fill(username);
      await signIn.getByLabel('Password').fill(password);
      await signIn.getByRole('button', { name: 'Sign in' }).click();
      await page.getByRole('button', { name: 'Sign out' }).waitFor();
    }
    async function logout(page) {
      await page.getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL(f.origin + '/');
      await page.getByRole('button', { name: 'Sign in' }).waitFor();
      assert.equal((await page.request.get(f.origin + '/api/auth/session')).status(), 401);
    }
    async function fetchBookings(page) {
      const result = await page.request.get(f.origin + '/api/appointments');
      assert.equal(result.status(), 200);
      return (await result.json()).appointments;
    }
    async function book(page, startsAt, action, review = async () => {}, doctorId = f.actors.doctor) {
      const dialog = page.locator('#manualBooking');
      await dialog.waitFor();
      const specialty = dialog.getByLabel('Specialty');
      if (!(await specialty.inputValue())) await specialty.selectOption('general');
      const doctor = dialog.locator('select[name=doctor]');
      if (!(await doctor.inputValue())) await doctor.selectOption(f.actors.doctor);
      const date = await page.evaluate(value => window.CityHealthTime.localDay(value), startsAt);
      await dialog.getByLabel('Appointment date').fill(date);
      const desired = f.store.appointments.available(doctorId, startsAt, startsAt + 1)[0];
      assert.ok(desired);
      await dialog.getByLabel('Available time').selectOption(desired.id);
      await dialog.getByRole('button', { name: 'Review appointment' }).click();
      await dialog.getByRole('heading', { name: 'Review your appointment' }).waitFor();
      await review(dialog);
      const submission = page.waitForResponse(response => response.request().method() === 'POST' &&
        /\/api\/appointments(?:\/[^/]+\/reschedule)?$/.test(response.url()));
      await dialog.getByRole('button', { name: action, exact: true }).click();
      const result = await submission;
      assert.equal(result.status(), action === 'Confirm reschedule' ? 200 : 201, 'Booking write status');
      await dialog.getByText(/^Confirmed · CH-/).waitFor();
      await dialog.getByRole('button', { name: 'Close' }).click();
    }
  } catch (error) {
    process.stdout.write(messages.join('\n') + '\n');
    throw error;
  } finally {
    await browser?.close();
    await f.close();
    if (seedDirectory) await rm(seedDirectory, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
