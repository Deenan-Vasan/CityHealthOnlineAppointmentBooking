'use strict';

require('dotenv').config();
const { whatsappConfig, phonePattern, uuidPattern, validVobizAuthId, validVobizAuthToken } = require('../backend/config/whatsapp');
const { isPublicHttpsOrigin } = require('../backend/config/public-origin');
const { createVobiz, VobizError, templateAuditReport } = require('../backend/services/vobiz');

async function main() {
  const canonicalOrigin = (process.env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).find(isPublicHttpsOrigin);
  const config = whatsappConfig({ ...process.env, CITYHEALTH_WHATSAPP_ENABLED: 'false',
    CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN: process.env.CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN || canonicalOrigin });
  const required = {
    VOBIZ_AUTH_ID: validVobizAuthId(config.authId),
    VOBIZ_AUTH_TOKEN: validVobizAuthToken(config.token),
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
  const report = templateAuditReport(config, await createVobiz(config).list());
  for (const entry of report) process.stdout.write(JSON.stringify(entry) + '\n');
  if (report.some(template => !template.eligible)) process.exitCode = 1;
}

main().catch(error => {
  const code = error instanceof VobizError && error.status ? ' HTTP ' + error.status : '';
  process.stderr.write('Read-only WhatsApp template audit failed.' + code + '\n');
  if (error instanceof VobizError && [401, 403, 404].includes(error.status)) {
    process.stderr.write('Check the matching account credential pair and the channel assignment in Vobiz.\n');
  }
  process.exitCode = 1;
});
