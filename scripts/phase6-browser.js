'use strict';

const assert = require('node:assert/strict');
const { fixture, phone } = require('./phase6-fixture');

async function run() {
  const { chromium } = require(process.env.CITYHEALTH_PLAYWRIGHT || 'playwright-core');
  const f = await fixture();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CITYHEALTH_CHROME, headless: true });
    const desktop = await pageFor('patient', { width: 1440, height: 900 });
    const mobile = await pageFor('patient', { width: 390, height: 844 });
    const doctor = await pageFor('doctor', { width: 1440, height: 900 });
    const section = page => page.locator('#dashboardWhatsApp');
    const button = (page, label) => section(page).getByRole('button', { name: label, exact: true });
    await section(desktop).getByText('WhatsApp notifications are off.', { exact: false }).waitFor();
    await section(mobile).getByText('WhatsApp notifications are off.', { exact: false }).waitFor();
    const patientForm = section(mobile).locator('form');
    await patientForm.getByLabel('WhatsApp number', { exact: true }).fill(phone);
    await patientForm.getByRole('checkbox').check();
    await button(mobile, 'Save preference').click();
    await section(mobile).getByText('Verification pending', { exact: false }).waitFor();
    const challengeResponse = mobile.waitForResponse(response => response.url().endsWith('/whatsapp/verification') && response.ok());
    await button(mobile, 'Verify WhatsApp number').click();
    const { code } = await (await challengeResponse).json();
    await section(mobile).getByRole('link', { name: 'Open verification in WhatsApp' }).waitFor();
    assert.equal(await f.webhook({ message: { id: 'wamid.browserVerify', from: phone.slice(1), type: 'text', text: { body: code } } }), 200);
    await button(desktop, 'Refresh notifications').click();
    await section(desktop).getByText('Number verified', { exact: false }).waitFor();
    await f.newBooking();
    await f.wa.tick();
    await button(desktop, 'Refresh notifications').click();
    await section(desktop).getByText('Notification history', { exact: true }).click();
    await section(desktop).getByText('Dry run · no message sent', { exact: false }).waitFor();
    assert.equal(f.sends.length, 0);
    await button(mobile, 'Refresh notifications').click();
    await section(mobile).getByText('Number verified', { exact: false }).waitFor();
    await button(mobile, 'Withdraw consent').click();
    await section(mobile).getByText('Consent withdrawn.', { exact: true }).waitFor();
    assert.equal((await f.profile()).state, 'withdrawn');
    await doctor.locator('#dashboardRole').getByText('Doctor dashboard', { exact: true }).waitFor();
    assert.equal(await section(doctor).isVisible(), false);
    process.stdout.write('Desktop and mobile notification preferences passed with a synthetic signed webhook and no external delivery.\n');

    async function pageFor(role, viewport) {
      const context = await browser.newContext({ viewport });
      const [name, value] = f.cookies[role].split('=');
      await context.addCookies([{ name, value, url: f.origin }]);
      await context.route('**/*', route => route.request().url().startsWith(f.origin) ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(f.origin + '/dashboard');
      return page;
    }
  } finally {
    await browser?.close();
    await f.close();
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
