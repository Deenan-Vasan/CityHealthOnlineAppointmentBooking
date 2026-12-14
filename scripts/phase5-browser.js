'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { makeFixture, packet, quoted, directions } = require('./phase5-fixture');

async function run() {
  const { chromium } = require(process.env.CITYHEALTH_PLAYWRIGHT || 'playwright-core');
  const fixture = await makeFixture();
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CITYHEALTH_CHROME, headless: true });
    const doctor = await pageFor('doctor', { width: 1440, height: 900 });
    const patient = await pageFor('patient', { width: 390, height: 844 });
    const action = (page, name) => page.getByRole('button', { name, exact: true }).first();
    await Promise.all([doctor, patient].map(async page => {
      await action(page, 'Join consultation').click();
      await page.locator('#consultationJoin').click();
      await page.locator('#scribePanel summary').click({ timeout: 5000 }).catch(async error => {
        const status = await page.locator('#consultationStatus').textContent();
        throw new Error('The scribe panel did not open. Consultation status: ' + status + '\n' + error.message);
      });
    }));
    assert.equal(fixture.counters.start, 0);
    await action(patient, 'Decline').click();
    await patient.getByText('You declined.', { exact: false }).waitFor();
    await action(doctor, 'Consent to transcription and AI drafting').click();
    assert.equal(fixture.counters.start, 0);
    await action(patient, 'Consent to transcription and AI drafting').click();
    await Promise.all([doctor, patient].map(async page => {
      await page.getByText('Transcription is active.', { exact: true }).waitFor();
      await action(page, 'Show live captions').click();
    }));
    const { publisherUid } = await fixture.state('doctor');
    const doctorUid = await doctor.evaluate(() => window.syntheticRtc.uid);
    const patientUid = await patient.evaluate(() => window.syntheticRtc.uid);
    const messages = [packet(patientUid), packet(doctorUid, directions)];
    for (const page of [doctor, patient]) {
      await page.evaluate(({ publisherUid, messages }) => {
        for (const message of messages) window.syntheticRtc.emit('stream-message', publisherUid, Uint8Array.from(atob(message), c => c.charCodeAt(0)));
      }, { publisherUid, messages });
      await page.locator('#scribeCaptions').getByText('Patient · ' + quoted, { exact: true }).waitFor();
      await page.locator('#scribeCaptions').getByText('Doctor · ' + directions, { exact: true }).waitFor();
    }
    await action(patient, 'Hide live captions').click();
    assert.equal((await fixture.state('patient')).decision, 'accepted');
    const received = () => fixture.store.db.get('SELECT count(*) AS n FROM scribe_segments').n;
    for (let i = 0; i < 50 && received() < 2; i++) await delay(100);
    assert.equal(received(), 2);
    await doctor.evaluate(uid => window.syntheticRtc.emit('user-joined', { uid }), patientUid);
    await action(doctor, 'Complete consultation').click();
    await action(doctor, 'Confirm completion').click();
    await action(doctor, 'Close').click();
    await patient.locator('#consultationClose').click();
    await action(doctor, 'Consultation notes').click();
    await action(doctor, 'Generate AI draft').click();
    await doctor.getByText('AI-generated draft. Verify', { exact: false }).waitFor();
    await patient.reload();
    await patient.getByText('Summary pending review', { exact: true }).first().waitFor();
    assert.equal(await patient.getByRole('button', { name: 'View approved summary' }).count(), 0);
    const flagged = doctor.locator('.clinical-form input[type="checkbox"]:checked');
    while (await flagged.count()) await flagged.first().uncheck();
    await action(doctor, 'Save doctor revision').click();
    await action(doctor, 'Approve summary').waitFor();
    doctor.once('dialog', dialog => dialog.accept());
    await action(doctor, 'Approve summary').click();
    await doctor.locator('#clinicalContent').getByText(/^Approved /).waitFor();
    await patient.reload();
    await action(patient, 'View approved summary').click();
    await patient.locator('#clinicalContent').getByText(quoted, { exact: true }).waitFor();
    assert.equal(await patient.locator('#clinicalContent').getByText('Unsupported example', { exact: false }).count(), 0);
    assert.equal(await patient.locator('#clinicalContent details').count(), 0);
    const downloaded = patient.waitForEvent('download');
    await action(patient, 'Download summary').click();
    assert.equal((await downloaded).suggestedFilename(), 'CityHealth-consultation-summary.txt');
    assert.equal(fixture.counters.drafts, 1);
    assert.ok(fixture.counters.stop > 0);
    process.stdout.write('Doctor desktop and patient mobile workflows passed with mocked Agora RTC/STT and OpenAI.\n');

    async function pageFor(role, viewport) {
      const context = await browser.newContext({ viewport, acceptDownloads: true });
      const [name, value] = fixture.cookies[role].split('=');
      await context.addCookies([{ name, value, url: fixture.origin }]);
      await context.route('**/*', route => route.request().url().startsWith(fixture.origin) ? route.continue() : route.abort());
      await context.addInitScript(() => {
        window.AgoraRTC = { createClient() {
          const events = new Map();
          const client = {
            connectionState: 'CONNECTED', remoteUsers: [],
            on: (event, handler) => events.set(event, handler),
            off: event => events.delete(event),
            emit: (event, ...args) => events.get(event)?.(...args),
            join: async (_appid, _channel, _token, uid) => { client.uid = uid; return uid; },
            leave: async () => {},
          };
          window.syntheticRtc = client;
          return client;
        } };
      });
      const page = await context.newPage();
      page.on('pageerror', error => { process.stderr.write(error.message + '\n'); });
      await page.goto(fixture.origin + '/dashboard');
      return page;
    }
  } finally {
    await browser?.close();
    await fixture.close();
  }
}

run().catch(error => { console.error(error.message); process.exitCode = 1; });
