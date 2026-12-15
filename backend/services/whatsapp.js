'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');
const { phonePattern, uuidPattern } = require('../config/whatsapp');
const { whatsappRepository } = require('../db/whatsapp');
const { createVobiz, templateSpec, makeTemplate, VobizError } = require('./vobiz');
const { HttpError } = require('../middleware/security');

const templateStatuses = new Set(['approved','pending','pending_review','rejected','paused','disabled']);

function list(value) { return Array.isArray(value) ? value : []; }
function signed(bytes, signature, secret) {
  return Buffer.isBuffer(bytes) && typeof signature === 'string' && /^[a-f0-9]{64}$/i.test(signature) &&
    timingSafeEqual(createHmac('sha256', secret).update(bytes).digest(), Buffer.from(signature, 'hex'));
}

function createWhatsApp({ db, appointments, config, transport, clock, logger, scheduling }) {
  const repo = whatsappRepository(db, config, clock);
  const vobiz = createVobiz(config, transport);
  let registry = null;
  let checked = 0;
  let busy = false;
  let maintained = 0;
  let providerPause = 0;
  let refresh;

  function timestamp(input) {
    const number = typeof input === 'string' && /^\d{1,12}$/.test(input) ? Number(input) * 1000 : 0;
    return number > 0 && number <= clock() + 10 * 60000 ? number : 0;
  }

  function webhook(raw, signature, type) {
    if (!config.enabled || !config.webhookReady) throw new HttpError(404, 'Not found.');
    if (!signed(raw, signature, config.webhookSecret)) throw new HttpError(401, 'Webhook signature is invalid.');
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'Invalid webhook.'); }
    if (!body || typeof body.event_id !== 'string' || !uuidPattern.test(body.event_id) ||
        body.account_id !== config.authId || typeof body.event_type !== 'string' ||
        (type && type !== body.event_type)) throw new HttpError(400, 'Invalid webhook.');
    const occurred = Date.parse(body.occurred_at);
    if (!Number.isFinite(occurred) || occurred > clock() + 10 * 60000 || occurred < clock() - 7 * 86400000) {
      throw new HttpError(400, 'Webhook timestamp is invalid.');
    }
    if (!['message.inbound', 'message.status'].includes(body.event_type)) return;
    db.transaction(() => {
      const inserted = db.run('INSERT INTO whatsapp_webhooks VALUES(?,?) ON CONFLICT DO NOTHING', body.event_id, clock());
      if (!inserted.changes) return;
      for (const entry of list(body.payload?.entry)) {
        if (entry?.id !== config.waba) continue;
        for (const change of list(entry.changes)) {
          const value = change?.value;
          if (change?.field !== 'messages' || value?.messaging_product !== 'whatsapp' ||
              !config.phoneId || value.metadata?.phone_number_id !== config.phoneId) continue;
          if (body.event_type === 'message.status') {
            for (const item of list(value.statuses)) {
              if (typeof item?.recipient_id !== 'string') continue;
              const number = '+' + item.recipient_id;
              if (phonePattern.test(number)) repo.receipt(item.id, item.status, repo.destination(number), timestamp(item.timestamp));
            }
          } else {
            for (const message of list(value.messages)) {
              if (typeof message?.from !== 'string') continue;
              const number = '+' + message.from;
              const sentAt = timestamp(message.timestamp);
              if (!phonePattern.test(number) || !sentAt) continue;
              const sender = repo.destination(number);
              if (message.type === 'text' && sentAt >= clock() - 10 * 60000) {
                const text = message.text?.body;
                if (typeof text === 'string' && /^stop$/i.test(text.trim())) repo.withdrawBySender(sender);
                else repo.confirmPhone(sender, text);
              } else repo.button(sender, message, sentAt);
            }
          }
        }
      }
    });
  }

  const getTemplates = async (sync = false) => {
    if (!config.enabled || config.dryRun) throw new HttpError(503, 'Live template synchronization is disabled.');
    if (sync && refresh) await refresh.catch(() => {});
    if (sync || !refresh) {
      const job = (async () => {
        if (sync) await vobiz.sync();
        const records = await vobiz.list();
        registry = records;
        checked = clock();
      })();
      refresh = job;
      try { await job; } finally { if (refresh === job) refresh = null; }
    } else await refresh;
    return Object.values(config.templates).map(template => {
      const row = registry.find(item => item.name === template.name && item.language === template.language &&
        item.channel_id === config.channel && item.waba_id === config.waba);
      const status = typeof row?.status === 'string' ? row.status.toLowerCase() : '';
      return { name: template.name, language: template.language, status: templateStatuses.has(status) ? status : 'unavailable',
        eligible: Boolean(templateSpec(config, template, registry)) };
    });
  };

  function templateStatus(kind) {
    const template = config.templates[kind];
    if (!template?.definition) return 'template_unavailable';
    if (providerPause > clock()) return 'provider_unavailable';
    if (!registry || clock() - checked >= 60000) return 'template_pending';
    return templateSpec(config, template, registry) ? 'approved' : 'template_unavailable';
  }

  function confirmationStatus(appointment) {
    const item = db.get(`SELECT * FROM whatsapp_events WHERE appointment_id=? AND patient_id=? AND kind='confirmation'`,
      appointment.id, appointment.patientId);
    if (!item) return 'not_applicable';
    if (item.state !== 'queued') return item.state;
    if (!config.enabled) return 'disabled';
    if (!repo.isCurrent(item, appointment) || item.expires_at <= clock()) return 'not_applicable';
    if (!repo.eligible(repo.contact(item.patient_id), item)) return 'skipped';
    if (config.dryRun) return 'dry_run';
    const template = templateStatus('confirmation');
    return template === 'approved' ? 'queued' : template;
  }

  function dryDefinition(kind, template) {
    if (template.definition) return template.definition;
    return { parameters: kind === 'summary' ? ['dashboardUrl'] :
      ['bookingId', 'doctorName', 'appointmentDate', 'appointmentTime', 'consultationType'] };
  }

  function candidate(id) {
    const item = repo.event(id);
    if (item?.state !== 'queued' || item.due_at > clock() || item.expires_at <= clock()) return null;
    const scheduled = scheduling?.delivery('whatsapp', item.id);
    if (scheduled && !scheduled.allowed) {
      if (!scheduled.defer) repo.update(id, 'superseded', scheduled.reason);
      return null;
    }
    const appointment = appointments.find(item.appointment_id);
    if (!repo.isCurrent(item, appointment)) {
      repo.update(id, 'superseded', 'appointment_changed');
      return null;
    }
    const contact = repo.contact(item.patient_id);
    if (!repo.eligible(contact, item) || (item.verified_generation !== null &&
        (contact.verified_at !== item.verified_generation || contact.phone_hash !== item.destination_hash))) {
      repo.update(id, 'skipped', 'no_consent');
      return null;
    }
    return { item, appointment };
  }

  function claim(id) {
    return db.transaction(() => {
      const selection = candidate(id);
      if (!selection) return null;
      const { item, appointment } = selection;
      const template = config.templates[item.kind];
      const definition = config.dryRun ? dryDefinition(item.kind, template) : templateSpec(config, template, registry || []);
      if (!definition) {
        repo.update(id, 'skipped', 'template_unavailable');
        return null;
      }
      const buttons = (definition.buttons || []).filter(action => action !== 'dashboard');
      const attempt = repo.startAttempt(item, repo.contact(item.patient_id), buttons);
      try {
        return { ...attempt, expires: item.expires_at,
          payload: makeTemplate(config, template, definition, appointment, attempt.replies, scheduling?.zone(item.patient_id)) };
      } catch (error) {
        if (!(error instanceof VobizError)) throw error;
        repo.finishAttempt(attempt, 'failed', 'invalid_parameters');
        return null;
      }
    });
  }

  function retryTime(header, number) {
    const raw = /^\d+$/.test(header || '') ? Number(header) * 1000 : Date.parse(header) - clock();
    return clock() + Math.max(30000 * 2 ** (number - 1), Number.isFinite(raw) ? raw : 0);
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (!maintained || clock() - maintained >= 60000) {
        repo.maintenance();
        maintained = clock();
      }
      if (!config.enabled || providerPause > clock()) return;
      const allowScheduled = !scheduling || scheduling.liveDispatch();
      const queue = db.all(`SELECT e.id FROM whatsapp_events e WHERE e.state='queued' AND e.due_at<=? AND e.expires_at>?
        AND (?=1 OR NOT EXISTS (SELECT 1 FROM reminder_jobs j WHERE j.whatsapp_id=e.id)) ORDER BY e.due_at,e.id LIMIT 15`,
        clock(), clock(), Number(allowScheduled));
      for (const { id } of queue) {
        const selection = db.transaction(() => candidate(id));
        if (!selection) continue;
        const { item } = selection;
        if (!config.dryRun && !config.templates[item.kind].definition) {
          db.transaction(() => { if (candidate(id)) repo.update(id, 'skipped', 'template_unavailable'); });
          continue;
        }
        if (!config.dryRun && (!registry || clock() - checked >= 60000)) {
          try { await getTemplates(); } catch {
            providerPause = clock() + 60000;
            logger.warn('CityHealth WhatsApp template lookup failed.');
            return;
          }
        }
        const attempt = claim(id);
        if (!attempt) continue;
        if (config.dryRun) {
          db.transaction(() => repo.finishAttempt(attempt, 'dry_run'));
          continue;
        }
        try {
          const response = await vobiz.send(attempt.to, attempt.payload);
          db.transaction(() => repo.accepted(attempt, response));
        } catch (error) {
          const code = error instanceof VobizError ? error.status : 0;
          db.transaction(() => {
            if (code === 429) {
              providerPause = retryTime(error.retryAfter, attempt.number);
              const retry = attempt.number < 4 && providerPause < attempt.expires;
              repo.finishAttempt(attempt, retry ? 'queued' : 'failed', 'rate_limited', retry ? providerPause : null);
            } else {
              const unknown = code === 0 || code >= 500 || code === 408;
              repo.finishAttempt(attempt, unknown ? 'unknown' : 'failed',
                unknown ? 'outcome_unknown' : 'provider_rejected');
            }
          });
          if (code === 429) return;
          if ([0, 401, 403, 408].includes(code) || code >= 500) {
            providerPause = clock() + 60000;
            return;
          }
        }
      }
    } finally { busy = false; }
  }

  return { repo, tick, webhook, getTemplates, templateStatus, confirmationStatus, enqueueReminder: repo.enqueueReminder };
}

module.exports = { createWhatsApp, signed };
