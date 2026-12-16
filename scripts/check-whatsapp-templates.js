'use strict';

require('dotenv').config();
const { whatsappConfig, phonePattern, uuidPattern } = require('../backend/config/whatsapp');
const { createVobiz, VobizError, templateReport } = require('../backend/services/vobiz');

async function main() {
  const config = whatsappConfig({ ...process.env, CITYHEALTH_WHATSAPP_ENABLED: 'false' });
  const required = {
    VOBIZ_AUTH_ID: /^MA_[A-Za-z0-9]+$/.test(config.authId || ''),
    VOBIZ_AUTH_TOKEN: Boolean(config.token && !/^YOUR_/.test(config.token)),
    VOBIZ_WHATSAPP_CHANNEL_ID: uuidPattern.test(config.channel || ''),
    VOBIZ_WHATSAPP_WABA_ID: /^\d{1,30}$/.test(config.waba || ''),
    VOBIZ_WHATSAPP_BUSINESS_PHONE: phonePattern.test(config.businessPhone || ''),
  };
  const missing = Object.keys(required).filter(name => !required[name]);
  if (missing.length) {
    process.stderr.write('Missing or invalid settings: ' + missing.join(', ') + '\n');
    process.exitCode = 1;
    return;
  }
  const report = templateReport(config, await createVobiz(config).list());
  for (const { name, language, status, eligible } of report) {
    const definition = Object.values(config.templates).find(template => template.name === name).definition;
    process.stdout.write(JSON.stringify({ name, language, status, eligible,
      fields: definition?.parameters ?? [], buttons: definition?.buttons ?? [] }) + '\n');
  }
  if (report.some(template => !template.eligible)) process.exitCode = 1;
}

main().catch(error => {
  const code = error instanceof VobizError && error.status ? ' HTTP ' + error.status : '';
  process.stderr.write('Read-only WhatsApp template audit failed.' + code + '\n');
  process.exitCode = 1;
});
