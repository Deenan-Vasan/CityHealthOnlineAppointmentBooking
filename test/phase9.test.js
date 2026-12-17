'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { Script } = require('node:vm');
const { openDatabase } = require('../backend/db/sqlite');

const root = resolve(__dirname, '..');

test('HTML has unique IDs, valid inline scripts and private forms use POST even without JavaScript', () => {
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  assert.match(html, /^<!doctype html>/i);
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(ids.length, new Set(ids).size);
  for (const [, body] of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new Script(body);
  const forms = [...html.matchAll(/<form\b[^>]*>/g)];
  assert.ok(forms.length > 0);
  for (const [form] of forms) assert.match(form, /\bmethod="post"/i);
});

test('offline CLI bootstrap, real startup, shutdown and restart preserve a booking and revoke the old process session',
  { timeout: 45000 }, async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'cityhealth-phase9-server-'));
    const filename = join(workdir, 'synthetic.sqlite');
    const port = await localPort();
    const origin = 'http://127.0.0.1:' + port;
    const env = { PORT: String(port), HOST: '127.0.0.1', CITYHEALTH_DATABASE_PATH: filename };
    const adminPassword = 'Synthetic administrator only';
    const patientPassword = 'Synthetic patient for restart';
    const doctorPassword = 'Synthetic doctor for restart';
    let child;
    let exited;
    try {
      cli('migrate');
      const migrated = openDatabase(filename);
      try {
        assert.equal(migrated.get('PRAGMA user_version').user_version, 10);
        assert.deepEqual(migrated.all('PRAGMA foreign_key_check'), []);
      } finally { migrated.close(); }
      cli('bootstrap-admin', ['phase9-admin', 'Synthetic Administrator'], adminPassword);
      cli('seed', [], patientPassword + '\n' + doctorPassword);
      const privateDirs = () => readdirSync(workdir).filter(name => name.startsWith('cityhealth-doctor-credentials-'));
      assert.equal(privateDirs().length, 1);
      const credentialsDir = join(workdir, privateDirs()[0]);
      const credentialsPath = join(credentialsDir, 'credentials-cityhealth-doctors.json');
      assert.equal(statSync(credentialsDir).mode & 0o777, 0o700);
      assert.equal(statSync(credentialsPath).mode & 0o777, 0o600);
      const credentials = JSON.parse(readFileSync(credentialsPath, 'utf8'));
      const seeded = openDatabase(filename);
      try {
        const specialties = seeded.all('SELECT id FROM specialties');
        assert.equal(credentials.length, specialties.length * 2);
        assert.equal(new Set(credentials.map(entry => entry.password)).size, credentials.length);
        for (const { id } of specialties) {
          for (const entry of credentials.filter(entry => entry.specialty === id)) {
            const { n, last } = seeded.get('SELECT count(*) n,max(starts_at) last FROM availability WHERE doctor_id=?', entry.username);
            assert.ok(n >= 112);
            assert.ok(last > Date.now() + 27 * 86400000 && last <= Date.now() + 28 * 86400000);
          }
          assert.equal(credentials.filter(entry => entry.specialty === id).length, 2);
        }
      } finally { seeded.close(); }
      await start();

      for (const path of ['/', '/css/portal.css', '/js/portal.js', '/assets/cityhealth-consultation.jpg']) {
        assert.equal((await api(path)).status, 200, path);
      }
      const readiness = await api('/api/ready');
      assert.equal(readiness.status, 200);
      assert.equal(readiness.headers.get('cache-control'), 'no-store');
      for (const path of ['/.env', '/.env.whatsapp-template-review.json', '/deploy/ec2/cityhealth.service', '/.env.example', '/backend/db/migrations/001-initial.sql',
        '/CityHealthOnlineAppointmentBooking-main/server.js', '/data/synthetic.sqlite', '/.git/config']) {
        assert.equal((await api(path)).status, 404, path);
      }
      assert.deepEqual(await (await api('/api/config')).json(), { voiceEnabled: false, rtcLogLevel: 1 });

      const admin = await login('phase9-admin', adminPassword, 'administrator');
      assert.equal((await api('/api/admin/reminders', { cookie: admin })).status, 200);
      const patient = await login('synthetic-patient', patientPassword, 'patient');
      const doctor = await login('synthetic-doctor-general', doctorPassword, 'doctor');
      await login(credentials[0].username, credentials[0].password, 'doctor');
      assert.equal((await api('/api/patients/me/record', { cookie: doctor })).status, 403);
      const day = time => new Date(time).toISOString().slice(0, 10);
      const range = new URLSearchParams({ from: day(Date.now()), to: day(Date.now() + 2 * 86400000) });
      const available = await api('/api/doctors/synthetic-doctor-general/availability?' + range, { cookie: patient });
      assert.equal(available.status, 200);
      const { slots } = await available.json();
      assert.ok(slots.length > 0);
      const booked = await api('/api/appointments', { cookie: patient, body: { slotId: slots[0].id } });
      assert.equal(booked.status, 201);
      const { appointment } = await booked.json();

      await stop();
      cli('seed');
      assert.equal(privateDirs().length, 1);
      await start();
      assert.equal((await api('/api/auth/session', { cookie: patient })).status, 401);
      const renewed = await login('synthetic-patient', patientPassword, 'patient');
      const detail = await api('/api/appointments/' + appointment.id, { cookie: renewed });
      assert.equal(detail.status, 200);
      assert.equal((await detail.json()).appointment.startsAt, appointment.startsAt);
    } finally {
      await stop();
      rmSync(workdir, { recursive: true, force: true });
    }

    function cli(command, options = [], input) {
      const result = spawnSync(process.execPath, [join(root, 'scripts/cityhealth-db.js'), command, ...options],
        { cwd: workdir, env, input, encoding: 'utf8', timeout: 20000 });
      assert.equal(result.status, 0, command + ' did not succeed');
    }
    async function start() {
      child = spawn(process.execPath, [join(root, 'server.js')], { cwd: workdir, env, stdio: 'ignore' });
      exited = once(child, 'exit');
      for (let tries = 0; tries < 100; tries++) {
        assert.equal(child.exitCode, null, 'Server exited before health check');
        const health = await api('/api/health').catch(() => null);
        if (health?.ok) return;
        await delay(40);
      }
      assert.fail('Server did not become healthy');
    }
    async function stop() {
      if (!child) return;
      child.kill('SIGTERM');
      await exited;
      child = null;
    }
    function api(path, { body, cookie } = {}) {
      const headers = cookie ? { Cookie: cookie } : {};
      if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'X-CityHealth-Request': '1' });
      return fetch(origin + path, { method: body === undefined ? 'GET' : 'POST', headers,
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(1500) });
    }
    async function login(username, password, role) {
      const response = await api('/api/auth/login', { body: { username, password } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).user.role, role);
      return response.headers.get('set-cookie').split(';')[0];
    }
  });

async function localPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
