'use strict';

const minute = 60000;

function reminderConfig(env) {
  const value = (key, fallback, min, max) => {
    const n = Number(env['CITYHEALTH_REMINDER_' + key] ?? fallback);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('Invalid reminder setting: ' + key);
    return n;
  };
  const whatsapp = value('WHATSAPP_HOURS_BEFORE', 24, 1, 168) * 60;
  const voice = value('VOICE_MINUTES_BEFORE', 30, 7, 4320);
  const join = value('JOIN_MINUTES_BEFORE', 15, 6, 90);
  const followup = value('FOLLOWUP_HOURS_BEFORE', 24, 1, 168) * 60;
  const standardWhatsApp = env.CITYHEALTH_REMINDER_WHATSAPP_ENABLED === 'true';
  if (!((!standardWhatsApp || whatsapp > voice) && followup > voice && voice > join)) {
    throw new Error('Reminder offsets must be ordered.');
  }
  if (![undefined,'true','false'].includes(env.CITYHEALTH_REMINDERS_ENABLED) ||
      ![undefined,'true','false'].includes(env.CITYHEALTH_REMINDERS_DRY_RUN) ||
      ![undefined,'true','false'].includes(env.CITYHEALTH_REMINDER_WHATSAPP_ENABLED)) throw new Error('Invalid reminder mode.');
  return {
    enabled: env.CITYHEALTH_REMINDERS_ENABLED === 'true', dryRun: env.CITYHEALTH_REMINDERS_DRY_RUN !== 'false',
    offsets: { confirmationCall: -1, reminder: whatsapp, voice, join, followup },
    standardWhatsApp,
    interval: value('WORKER_INTERVAL_MS', 10000, 1000, 60000),
    maxAttempts: value('MAX_ATTEMPTS', 3, 1, 5),
    batch: value('BATCH_SIZE', 10, 1, 50),
    leaseMs: 2 * minute,
  };
}

module.exports = { reminderConfig, minute };
