'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const dotenv = require('dotenv');
const { loadConfig } = require('../backend/config');

const endpoint = 'https://sipcm.agora.io/v1/api/pstn';
const secretKeys = ['CITYHEALTH_DEV_PSTN_GATEWAY_PATH_SECRET', 'CITYHEALTH_OUTBOUND_VOICE_GATEWAY_RELAY_SECRET',
  'CITYHEALTH_OUTBOUND_VOICE_CONTROL_SECRET'];

function mapAstroVani(source, targetAppId) {
  if (!source.AGORA_APP_ID || source.AGORA_APP_ID !== targetAppId) throw new Error('AstroVani Agora App ID is missing or differs.');
  const authorization = source.AGORA_PSTN_AUTH?.trim();
  const [peer, ...sipFields] = (source.AGORA_PSTN_SIP?.trim() || '').split(';');
  const sip = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(peer);
  const port = Number(sip?.[2]);
  const options = new Map();
  for (const field of sipFields) {
    const setting = /^(transport|username|password|srtp)=([^;\s]+)$/.exec(field);
    if (!setting || options.has(setting[1])) throw new Error('AstroVani SIP URI contains an unsupported or duplicate option.');
    options.set(setting[1], setting[2]);
  }
  const transport = options.get('transport');
  const username = options.get('username');
  const password = options.get('password');
  const srtp = options.get('srtp');
  const caller = source.VOBIZ_FROM_NUMBER?.trim();
  if (!/^Basic [a-zA-Z0-9+/=]+$/.test(authorization || '') || !sip || port < 1 || port > 65535 ||
      !['udp','tcp','tls'].includes(transport) || !username || !password || ![undefined,'true','false'].includes(srtp) ||
      !/^\+[1-9]\d{6,14}$/.test(caller || '') ||
      (source.AGORA_PSTN_REGION || 'AREA_CODE_AS').trim() !== 'AREA_CODE_AS' ||
      (source.AGORA_PSTN_ENDPOINT || endpoint).trim() !== endpoint) {
    throw new Error('AstroVani gateway authorization, SIP URI, caller ID, region, or endpoint needs verification.');
  }
  return { AGORA_PSTN_AUTHORIZATION: authorization, VOBIZ_SIP_HOST: sip[1], VOBIZ_SIP_PORT: String(port),
    VOBIZ_SIP_TRANSPORT: transport, VOBIZ_SIP_USERNAME: username, VOBIZ_SIP_PASSWORD: password, VOBIZ_SIP_CALLER_ID: caller,
    VOBIZ_SIP_SRTP: srtp ?? '' };
}

function configure(folder, sourceFile) {
  const file = path.join(folder, '.env');
  const stats = fs.lstatSync(file);
  if (!stats.isFile() || stats.nlink !== 1 || stats.uid !== process.getuid() || (stats.mode & 0o077)) {
    throw new Error('Use the owner-only isolated .env file.');
  }
  const original = fs.readFileSync(file, 'utf8');
  const env = dotenv.parse(original);
  const config = loadConfig(env);
  if (config.production || config.port !== 3002 || config.mobile.mode !== 'demo' ||
      fs.realpathSync(config.databasePath) !== fs.realpathSync(path.join(folder, 'synthetic-mobile.sqlite')) ||
      config.mobile.recipients.size !== 1 || config.outboundVoice.enabled || config.reminders.enabled ||
      config.scribe.enabled || config.whatsapp.demoTransactionWindow || config.outboundVoice.demoWindow || !config.whatsapp.dryRun) {
    throw new Error('Use the isolated port 3002 demo with live delivery disabled.');
  }
  const [recipient] = config.mobile.recipients;
  if (!recipient.startsWith('+91') || !recipient.endsWith('8989')) throw new Error('Unexpected isolated test recipient.');
  const updates = { AGORA_PSTN_ENDPOINT: endpoint, AGORA_PSTN_REGION: 'AREA_CODE_AS',
    CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS: recipient, CITYHEALTH_OUTBOUND_VOICE_COUNTRY_PREFIXES: '+91' };
  if (sourceFile) {
    const source = fs.lstatSync(sourceFile);
    if (!source.isFile() || source.nlink !== 1 || source.uid !== process.getuid() || (source.mode & 0o777) !== 0o600) {
      throw new Error('Use an owner-only AstroVani export.');
    }
    Object.assign(updates, mapAstroVani(dotenv.parse(fs.readFileSync(sourceFile, 'utf8')), config.agora.appId));
  }
  for (const key of secretKeys) updates[key] = env[key] || randomBytes(32).toString('hex');
  if (new Set(secretKeys.map(key => updates[key])).size !== secretKeys.length ||
      !/^[a-f0-9]{64}$/.test(updates[secretKeys[0]])) throw new Error('Use distinct private CityHealth relay secrets.');
  let next = original;
  for (const [key, value] of Object.entries(updates)) {
    if (env[key] === value) continue;
    if (/[\r\n\x00]/.test(value)) throw new Error('Unsupported configuration value.');
    const quote = ["'", '"', '`'].find(delimiter => !value.includes(delimiter));
    if (!quote) throw new Error('Unsupported configuration quoting.');
    const line = key + '=' + quote + value + quote;
    const record = new RegExp('^' + key + '=.*$', 'm');
    if (record.test(next)) next = next.replace(record, () => line);
    else next = next.trimEnd() + '\n' + line + '\n';
  }
  require('node:assert/strict').ok(require('node:util').isDeepStrictEqual(dotenv.parse(next), { ...env, ...updates }),
    'Private configuration did not round-trip');
  if (next !== original) {
    const temporary = file + '.pstn-' + randomBytes(8).toString('hex');
    fs.writeFileSync(temporary, next, { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(temporary, file); }
    finally { fs.rmSync(temporary, { force: true }); }
  }
}

if (require.main === module) {
  const [source, extra] = process.argv.slice(2);
  try {
    if (extra) throw new Error();
    configure(process.cwd(), source);
    console.info(source ? 'Matched AstroVani App ID and saved scoped isolated settings. Calling remains disabled.' :
      'Saved isolated region, test allowlists and private relay settings. Calling remains disabled.');
  } catch {
    console.error('Isolated PSTN configuration failed. Check the private input, matching App ID and disabled live settings.');
    process.exitCode = 1;
  }
}

module.exports = { mapAstroVani };
