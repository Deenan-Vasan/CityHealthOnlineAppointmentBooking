'use strict';

const { createHash, createHmac, timingSafeEqual } = require('node:crypto');
const { phonePattern, uuidPattern } = require('../config/whatsapp');
const { whatsappRepository } = require('../db/whatsapp');
const { createVobiz, templateSpec, templateReport, makeTemplate, VobizError } = require('./vobiz');
const { HttpError } = require('../middleware/security');


const transactionalKinds = new Set(['confirmation', 'rescheduled', 'cancelled']);

function list(value) { return Array.isArray(value) ? value : []; }
function signed(bytes, signature, secret) {
  return Buffer.isBuffer(bytes) && typeof signature === 'string' && /^[a-f0-9]{64}$/i.test(signature) &&
    timingSafeEqual(createHmac('sha256', secret).update(bytes).digest(), Buffer.from(signature, 'hex'));
}

function createWhatsApp({ db, appointments, config, transport, clock, logger, scheduling, permitsLive, permitsDemoWhatsApp }) {
  const repo = whatsappRepository(db, config, clock, permitsLive, permitsDemoWhatsApp);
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
    return templateReport(config, registry);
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
    const contact = repo.contact(item.patient_id);
    if (permitsDemoWhatsApp && config.hold) {
      if (!repo.demoDestination(contact) || contact.consent_at > item.created_at) return 'skipped';
      return demoTransactionEligible(item, appointment) && demoWindowHasAttemptAvailable() ? 'queued' : 'held_for_review';
    }
    if (!repo.eligible(contact, item)) return 'skipped';
    if (config.hold) return 'held_for_review';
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
          payload: makeTemplate(config, template, definition, appointment, attempt.replies, scheduling?.zone(item.patient_id),
            repo.payloadContext(item, appointment)) };
      } catch (error) {
        if (!(error instanceof VobizError)) throw error;
        repo.finishAttempt(attempt, 'failed', 'invalid_parameters');
        return null;
      }
    });
  }

  function reviewedTransaction(bookingId, registry, retry, kind = 'confirmation', eventId = null) {
    if (!config.hold || !config.enabled || !/^CH-[A-F0-9]{18}$/.test(bookingId)) {
      throw new HttpError(409, 'Use a committed Booking ID with WhatsApp held for review.');
    }
    const appointment = appointments.find(bookingId);
    const item = db.get(`SELECT * FROM whatsapp_events WHERE appointment_id=? AND kind=? ORDER BY id DESC LIMIT 1`, bookingId, kind);
    if (!transactionalKinds.has(kind) || (retry && kind !== 'confirmation') || (eventId !== null && eventId !== item?.id)) {
      throw new HttpError(409, 'Use the latest eligible transactional notification.');
    }
    if (!appointment || !item || item.due_at > clock() || item.expires_at <= clock() || !repo.isCurrent(item, appointment)) {
      throw new HttpError(409, 'No current notification is available for that booking.');
    }
    const original = retry && repo.retryableConfirmation(item);
    if (retry ? !original : item.state !== 'queued' || item.attempt_count !== 0) {
      throw new HttpError(409, retry ? 'A single confirmed rejection with no acceptance evidence is required.' :
        'No unattempted notification is available for that booking.');
    }
    const contact = repo.contact(item.patient_id);
    const target = permitsDemoWhatsApp ? repo.demoDestination(contact) : repo.verifiedDestination(item.patient_id);
    const eligible = permitsDemoWhatsApp ? target && contact.consent_at <= item.created_at :
      target && permitsLive?.(target.phone, true) && repo.eligible(contact, item);
    if (!contact?.mobile_synthetic || !eligible || (retry && item.destination_hash !== target.hash)) {
      throw new HttpError(409, 'The test destination lacks current authorization or consent.');
    }
    const template = config.templates[kind];
    const definition = templateSpec(config, template, registry);
    if (!definition || definition.buttons?.length || (kind !== 'confirmation' && template.language !== 'en')) {
      throw new HttpError(409, 'The template is unavailable for this held notification.');
    }
    const payload = makeTemplate(config, template, definition, appointment, {}, scheduling?.zone(item.patient_id),
      repo.payloadContext(item, appointment));
    const fields = payload.components[0].parameters.map(part => part.text);
    const message = definition.body.replace(/\{\{([1-9]\d*)\}\}/g, (_, position) => fields[Number(position) - 1]);
    const review = { bookingId, recipient: target.masked, verified: repo.channelVerified(contact), consent: true,
      ...(permitsDemoWhatsApp && { authorizedTestDestination: true }),
      template: template.name, language: template.language, header: definition.header, message, footer: definition.footer,
      automaticDelivery: false, ...(retry && { retry: true, priorAttemptCount: item.attempt_count, state: item.state }) };
    const scope = [config.authId, config.channel, config.waba, item.id, target.hash, target.verifiedAt, contact.consent_at, review];
    if (original) scope.push(original.started_at, original.completed_at, original.result);
    const fingerprint = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    return { item, contact, payload, review: { ...review, fingerprint } };
  }

  async function reviewConfirmation(bookingId, { retry = false, kind = 'confirmation' } = {}) {
    if (!config.hold || !config.enabled) throw new HttpError(409, 'WhatsApp hold is unavailable.');
    return reviewedTransaction(bookingId, await vobiz.list(), retry, kind).review;
  }

  async function releaseConfirmation(bookingId, fingerprint, { retry = false, kind = 'confirmation' } = {}) {
    if (!config.hold || !config.enabled) throw new HttpError(409, 'WhatsApp hold is unavailable.');
    if (config.demoTransactionStop) throw new HttpError(409, 'Transactional delivery is stopped.');
    const registry = await vobiz.list();
    const attempt = db.transaction(() => {
      const { item, contact, payload, review } = reviewedTransaction(bookingId, registry, retry, kind);
      if (fingerprint !== review.fingerprint) throw new HttpError(409, 'The booking or destination changed. Review it again.');
      return { ...repo.startAttempt(item, contact, []), expires: item.expires_at, payload };
    });
    await deliver(attempt, false);
    const event = repo.event(attempt.id);
    return { bookingId, state: event.state, providerIdRecorded: Boolean(event.provider_id) };
  }

  function demoWindowHasAttemptAvailable() {
    const window = config.demoTransactionWindow;
    return window && !config.demoTransactionStop && clock() >= window.from && clock() < window.until &&
      db.get(`SELECT count(*) AS used FROM whatsapp_attempts a JOIN whatsapp_events e ON e.id=a.event_id
        WHERE e.kind IN ('confirmation','rescheduled','cancelled') AND e.created_at>=?
          AND a.started_at>=? AND a.started_at<?`, window.from, window.from, window.until).used < window.limit;
  }

  function demoTransactionEligible(item, appointment) {
    const window = config.demoTransactionWindow;
    return Boolean(window && transactionalKinds.has(item.kind) && item.state === 'queued' && item.attempt_count === 0 &&
      item.created_at >= window.from && item.created_at < window.until && item.due_at <= clock() &&
      item.expires_at > clock() && repo.isCurrent(item, appointment) &&
      (item.kind === 'cancelled' || appointment.startsAt > clock()));
  }

  async function tickDemoTransactions() {
    if (!demoWindowHasAttemptAvailable()) return;
    const { from, until } = config.demoTransactionWindow;
    const candidates = db.all(`SELECT e.* FROM whatsapp_events e
      JOIN whatsapp_contacts c ON c.patient_id=e.patient_id AND c.mobile_synthetic=1 AND c.phone_hash=c.mobile_hash
      WHERE e.kind IN ('confirmation','rescheduled','cancelled') AND e.state='queued' AND e.attempt_count=0
        AND e.created_at>=? AND e.created_at<? AND e.due_at<=? AND e.expires_at>? AND c.consent_at<=e.created_at
      ORDER BY e.id`, from, until, clock(), clock());
    const ready = candidates.filter(item => config.templates[item.kind].language === 'en' &&
      repo.demoDestination(repo.contact(item.patient_id)) && demoTransactionEligible(item, appointments.find(item.appointment_id)));
    if (!ready.length) return;
    if (!registry || clock() - checked >= 60000) {
      try { registry = await vobiz.list(); checked = clock(); }
      catch {
        providerPause = clock() + 60000;
        logger.warn('CityHealth WhatsApp template lookup failed.');
        return;
      }
    }
    for (const candidate of ready) {
      const attempt = db.transaction(() => {
        const item = repo.event(candidate.id);
        if (!demoWindowHasAttemptAvailable() || !item || !demoTransactionEligible(item, appointments.find(item.appointment_id))) return null;
        let reviewed;
        try { reviewed = reviewedTransaction(item.appointment_id, registry, false, item.kind, item.id); }
        catch (error) {
          if (error.status !== 409 && !(error instanceof VobizError)) throw error;
          return null;
        }
        const claimed = repo.startAttempt(item, reviewed.contact, []);
        db.run('INSERT INTO audit_events(event,subject_id,occurred_at) VALUES(?,?,?)',
          'whatsapp_demo_transaction_attempt', String(item.id), clock());
        return { ...claimed, expires: item.expires_at, payload: reviewed.payload };
      });
      if (attempt && await deliver(attempt, false)) return;
    }
  }

  function retryTime(header, number) {
    const raw = /^\d+$/.test(header || '') ? Number(header) * 1000 : Date.parse(header) - clock();
    return clock() + Math.max(30000 * 2 ** (number - 1), Number.isFinite(raw) ? raw : 0);
  }

  async function deliver(attempt, mayRetry) {
    const context = {
      template: attempt.payload.name, language: attempt.payload.language.code,
      parameterCount: attempt.payload.components.find(component => component.type === 'body')?.parameters.length ?? 0,
      recipient: '•••• ' + attempt.to.slice(-4), eventId: attempt.id, attemptCount: attempt.number,
    };
    let response;
    try {
      response = await vobiz.send(attempt.to, attempt.payload);
      db.transaction(() => repo.accepted(attempt, response.message));
    } catch (error) {
      const diagnostics = error instanceof VobizError ? error.diagnostics : response?.diagnostics ?? {};
      const code = error instanceof VobizError ? error.status : diagnostics.httpStatus ?? 0;
      logger.warn('CityHealth WhatsApp send failed', {
        httpStatus: code || null, providerCode: diagnostics.code ?? null, providerSubcode: diagnostics.subcode ?? null,
        providerMessage: diagnostics.message ?? 'Provider response could not be confirmed.', requestId: diagnostics.requestId ?? null,
        vobizRequestId: diagnostics.vobizRequestId ?? null, ...context,
      });
      db.transaction(() => {
        if (code === 429 && !diagnostics.acceptanceEvidence) {
          providerPause = retryTime(error.retryAfter, attempt.number);
          const retry = mayRetry && attempt.number < 4 && providerPause < attempt.expires;
          repo.finishAttempt(attempt, retry ? 'queued' : 'failed', 'rate_limited', retry ? providerPause : null);
        } else {
          const unknown = diagnostics.acceptanceEvidence || ![400, 401, 403, 404, 405, 413, 415, 422].includes(code);
          repo.finishAttempt(attempt, unknown ? 'unknown' : 'failed',
            unknown ? 'outcome_unknown' : 'provider_rejected');
        }
      });
      if (code === 429) return true;
      if ([0, 401, 403, 408].includes(code) || code >= 500) {
        providerPause = clock() + 60000;
        return true;
      }
      return false;
    }
    const { message, diagnostics } = response;
    const report = {
      httpStatus: diagnostics.httpStatus, requestId: diagnostics.requestId, vobizRequestId: diagnostics.vobizRequestId,
      providerStatus: message.status, outboxState: repo.event(attempt.id).state, ...context,
    };
    if (message.status === 'failed') logger.warn('CityHealth WhatsApp provider reported failure', {
      ...report, providerCode: diagnostics.code, providerSubcode: diagnostics.subcode, providerMessage: diagnostics.message,
    });
    else logger.info?.('CityHealth WhatsApp provider response', report);
    return false;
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
      if (config.hold) {
        if (permitsDemoWhatsApp && config.demoTransactionWindow) await tickDemoTransactions();
        return;
      }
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
        if (await deliver(attempt, true)) return;
      }
    } finally { busy = false; }
  }

  return { repo, tick, webhook, getTemplates, reviewConfirmation, releaseConfirmation, templateStatus, confirmationStatus, enqueueReminder: repo.enqueueReminder };
}

module.exports = { createWhatsApp, signed };
