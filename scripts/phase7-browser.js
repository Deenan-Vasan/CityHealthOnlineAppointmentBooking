'use strict';

const assert = require('node:assert/strict');
const { voiceFixture } = require('./phase7-fixture');

async function run() {
  const { chromium } = require(process.env.CITYHEALTH_PLAYWRIGHT || 'playwright-core');
  const f = await voiceFixture(null, { env: { CITYHEALTH_OUTBOUND_VOICE_DRY_RUN: 'true' } });
  let browser;
  try {
    await f.verify();
    browser = await chromium.launch({ executablePath: process.env.CITYHEALTH_CHROME, headless: true });
    const patient = await pageFor('patient', '/dashboard', { width: 390, height: 844 });
    const admin = await pageFor('administrator', '/admin/voice-reminders', { width: 1440, height: 900 });
    const panel = patient.locator('#voiceReminderPanel');
    await panel.getByText('Voice reminders are off.', { exact: false }).waitFor();
    await panel.getByText('Verified destination', { exact: false }).waitFor();
    await panel.getByRole('checkbox').check();
    await panel.getByRole('button', { name: 'Enable AI reminder calls', exact: true }).click();
    await panel.getByText('Voice reminders enabled', { exact: false }).waitFor();
    await admin.getByRole('heading', { name: 'Outbound reminder test', exact: true }).waitFor();
    await admin.getByLabel('Booking ID', { exact: true }).fill(f.appointment.id);
    await admin.getByRole('button', { name: 'Review test call', exact: true }).click();
    await admin.getByText('Dry run. No outgoing call.', { exact: false }).waitFor();
    const dial = admin.getByRole('button', { name: 'Start test call', exact: true });
    assert.equal(await dial.isDisabled(), true);
    await admin.getByRole('checkbox').check();
    await dial.click();
    await admin.getByText('Queued', { exact: true }).waitFor();
    await f.voice.tick();
    await admin.getByText('Dry run · no call placed', { exact: true }).waitFor();
    await panel.getByRole('button', { name: 'Refresh reminder calls', exact: true }).click();
    await panel.getByText('Dry run · no call placed', { exact: false }).waitFor();
    await panel.getByRole('button', { name: 'Withdraw voice consent', exact: true }).click();
    await panel.getByText('Voice reminder consent withdrawn.', { exact: true }).waitFor();
    assert.equal((await f.preference()).optedIn, false);
    assert.equal((await f.profile()).state, 'verified');
    assert.equal(f.calls.length, 0);
    process.stdout.write('Mobile patient consent, desktop administrator confirmation and dry-run status passed without external calls.\n');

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
