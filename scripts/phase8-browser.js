'use strict';

const assert = require('node:assert/strict');
const { reminderFixture, hour, minute } = require('./phase8-fixture');

async function run() {
  const { chromium } = require(process.env.CITYHEALTH_PLAYWRIGHT || 'playwright-core');
  const f = await reminderFixture(null, { leadMs: 24 * hour + minute });
  let browser;
  try {
    await f.ready();
    f.reminders.tick();
    browser = await chromium.launch({ executablePath: process.env.CITYHEALTH_CHROME, headless: true });
    const patient = await pageFor('patient', '/dashboard', { width: 390, height: 844 });
    const admin = await pageFor('administrator', '/admin/reminders', { width: 1440, height: 900 });
    const schedule = patient.locator('#reminderSchedule');
    await schedule.getByRole('heading', { name: 'Reminder schedule and attendance' }).waitFor();
    await schedule.getByText('Appointment WhatsApp reminder', { exact: false }).waitFor();
    await schedule.getByRole('button', { name: 'Confirm attendance' }).click();
    await schedule.getByText('Attendance confirmed', { exact: true }).waitFor();
    await schedule.getByLabel('Quiet-hours time zone').selectOption('America/New_York');
    await schedule.getByRole('button', { name: 'Save calling time zone' }).click();
    await schedule.getByText('Calling time zone saved.', { exact: true }).waitFor();
    await admin.getByRole('heading', { name: 'Reminder scheduler' }).waitFor();
    await admin.getByText('Dry run', { exact: true }).waitFor();
    await admin.getByRole('button', { name: 'Pause scheduler' }).click();
    await admin.getByText('Scheduler paused.', { exact: true }).waitFor();
    assert.equal(await admin.getByRole('button', { name: 'Reconcile due jobs' }).isDisabled(), true);
    await admin.getByRole('button', { name: 'Resume scheduler' }).click();
    await admin.getByText('Scheduler resumed.', { exact: true }).waitFor();
    f.moveTo(f.kind('reminder').due_at);
    await admin.getByRole('button', { name: 'Verify dry run' }).click();
    await admin.getByText('Dry-run preview · Eligible 1', { exact: true }).waitFor();
    await admin.getByRole('button', { name: 'Reconcile due jobs' }).click();
    await admin.getByText('1 jobs examined.', { exact: true }).waitFor();
    await schedule.getByRole('button', { name: 'Refresh schedule' }).click();
    await schedule.getByText(/Appointment WhatsApp reminder.*Dry run/).waitFor();
    assert.equal(f.sends.length, 0);
    assert.equal(f.calls.length, 0);
    const denied = await patient.request.get(f.origin + '/api/admin/reminders');
    assert.equal(denied.status(), 403);
    process.stdout.write('Mobile patient reminder schedule and attendance, and desktop administrator dry run, pause, resume and reconciliation passed without external delivery.\n');

    async function pageFor(role, path, viewport) {
      const context = await browser.newContext({ viewport });
      const [name, value] = f.cookies[role].split('=');
      await context.addCookies([{ name, value, url: f.origin }]);
      await context.route('**/*', route => route.request().url().startsWith(f.origin) ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(f.origin + path);
      return page;
    }
  } finally {
    await browser?.close();
    await f.close();
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
