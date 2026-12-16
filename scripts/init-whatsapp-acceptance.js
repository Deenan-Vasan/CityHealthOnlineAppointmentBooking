'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const dotenv = require('dotenv');

function writeSettings(filename, settings) {
  const encoded = Object.entries(settings).map(([name, value]) => {
    for (const quote of ["'", '"', '`']) {
      const line = name + '=' + quote + value + quote;
      if (dotenv.parse(line)[name] === value) return line;
    }
    throw new Error('A setting cannot be copied safely.');
  });
  fs.writeFileSync(filename, encoded.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
}

function main() {
  const root = path.join(__dirname, '..');
  const original = dotenv.parse(fs.readFileSync(path.join(root, '.env')));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cityhealth-whatsapp-acceptance-'));
  try {
    const outbox = path.join(directory, 'codes');
    fs.mkdirSync(outbox, { mode: 0o700 });
    const settings = Object.fromEntries(Object.entries(original).filter(([key]) =>
      /^(?:AGORA_(?:APP_ID|APP_CERTIFICATE|CUSTOMER_ID|CUSTOMER_SECRET|API_BASE)|OPENAI_API_KEY|MURF_(?:API_KEY|VOICE_ID)|ANAM_(?:API_KEY|AVATAR_ID|AVATAR_RTC_UID)|VOBIZ_(?:AUTH_ID|AUTH_TOKEN|WHATSAPP_(?:CHANNEL_ID|WABA_ID|PHONE_NUMBER_ID|BUSINESS_PHONE)|TEMPLATE_[A-Z_]+)|CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS)$/.test(key)));
    Object.assign(settings, {
      NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '3002', ALLOWED_ORIGINS: 'http://127.0.0.1:3002',
      CITYHEALTH_DATABASE_PATH: path.join(directory, 'synthetic-mobile.sqlite'),
      CITYHEALTH_MOBILE_VERIFICATION: 'synthetic', CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX: outbox,
      CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS: '', CITYHEALTH_WHATSAPP_DATA_KEY: randomBytes(32).toString('hex'),
      VOBIZ_WHATSAPP_WEBHOOK_SECRET: randomBytes(32).toString('hex'),
      CITYHEALTH_WHATSAPP_ENABLED: 'true', CITYHEALTH_WHATSAPP_DRY_RUN: 'true', CITYHEALTH_DEV_WHATSAPP_HOLD: 'true',
      CITYHEALTH_OUTBOUND_VOICE_ENABLED: 'false', CITYHEALTH_REMINDERS_ENABLED: 'false', CITYHEALTH_SCRIBE_ENABLED: 'false',
    });
    writeSettings(path.join(directory, '.env'), settings);
    const patientPassword = randomBytes(24).toString('hex');
    const doctorPassword = randomBytes(24).toString('hex');
    const seeded = spawnSync(process.execPath, [path.join(root, 'scripts', 'cityhealth-db.js'), 'seed'],
      { cwd: directory, env: settings, input: patientPassword + '\n' + doctorPassword + '\n' });
    if (seeded.status !== 0) throw new Error('Synthetic seeding failed.');
    fs.writeFileSync(path.join(directory, 'credentials-acceptance.txt'),
      'synthetic-patient ' + patientPassword + '\nsynthetic-doctor-general ' + doctorPassword + '\n',
      { mode: 0o600, flag: 'wx' });
    process.stdout.write(directory + '\n');
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

try { main(); }
catch {
  console.error('Could not prepare an isolated WhatsApp acceptance environment. Check the local configuration.');
  process.exitCode = 1;
}
