'use strict';

const { actions, phonePattern, uuidPattern, validVobizAuthId, validVobizAuthToken } = require('../config/whatsapp');
const base = 'https://api.vobiz.ai/api/v1/Account/';

class VobizError extends Error {
  constructor(status, retryAfter, diagnostics = {}) {
    super('Vobiz request failed.');
    this.status = status;
    this.retryAfter = retryAfter;
    this.diagnostics = diagnostics;
  }
}

const rejectionMessages = new Map([
  ['131026', 'Meta could not deliver to the recipient.'],
  ['131042', 'Meta reported an account billing issue.'],
  ['131047', 'Meta reported a closed conversation window.'],
  ['132000', 'Meta reported a template parameter count mismatch.'],
  ['132001', 'Meta could not find the template in the requested language.'],
  ['132012', 'Meta reported a template parameter format mismatch.'],
  ['133010', 'Meta reported an unregistered sending number.'],
]);
const diagnosticCode = value => /^\d{1,8}$/.test(String(value)) ? String(value) : null;
const messageStatuses = new Set(['pending', 'sent', 'delivered', 'read', 'failed']);

function responseDiagnostics(response, payload, config) {
  const safeId = value => typeof value === 'string' && (uuidPattern.test(value) || /^req_[a-f0-9]{16,32}$/i.test(value)) &&
    ![config.authId, config.token, config.webhookSecret, config.channel].includes(value);
  const vobizRequestId = response.headers?.get('x-vobiz-request-id');
  const requestId = [response.headers?.get('x-request-id'), response.headers?.get('x-correlation-id'),
    payload?.request_id, payload?.correlation_id].find(safeId) ?? null;
  return { httpStatus: response.status, vobizRequestId: safeId(vobizRequestId) ? vobizRequestId : null, requestId };
}

async function readErrorBody(response) {
  let payload;
  try {
    const reader = response.body?.getReader();
    if (reader) {
      const decoder = new TextDecoder();
      let bytes = 0;
      let body = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { payload = JSON.parse(body + decoder.decode()); break; }
        bytes += value.byteLength;
        if (bytes > 16384) { void reader.cancel().catch(() => {}); break; }
        body += decoder.decode(value, { stream: true });
      }
    }
  } catch { /* HTTP status and safe headers remain available for non-JSON errors. */ }
  return payload;
}

function errorDiagnostics(response, payload, config) {
  const detail = typeof payload?.error === 'string' ? payload.error :
    payload?.error?.message || payload?.message || payload?.meta_error_description;
  const metaFailure = typeof detail === 'string' && /^meta send failed\b/i.test(detail);
  let nested;
  if (metaFailure && detail.includes('{')) {
    try { nested = JSON.parse(detail.slice(detail.indexOf('{')))?.error; } catch { /* The prefix still identifies Meta. */ }
  }
  const code = [payload?.meta_error_code, nested?.code, payload?.error?.code, payload?.code,
    metaFailure ? detail.match(/\(#(\d{1,8})\)/)?.[1] : null].map(diagnosticCode).find(Boolean) ?? null;
  const subcode = [nested?.error_subcode, payload?.error?.error_subcode, payload?.meta_error_subcode, payload?.error_subcode]
    .map(diagnosticCode).find(Boolean) ?? null;
  // Use fixed descriptions. Provider text may interpolate recipient details and credentials.
  const recognizedDetail = typeof detail === 'string' && [
    [/^(?:whatsapp )?channel not found\b/i, 'Vobiz could not find the channel.'],
    [/^open conversation required\b/i, 'Vobiz requires an open conversation for this message type.'],
    [/^missing (?:required )?field\b/i, 'Vobiz reported a missing required field.'],
  ].find(([pattern]) => pattern.test(detail))?.[1];
  const message = rejectionMessages.get(code) ?? (metaFailure ? 'Meta rejected the message.' :
    response.status === 401 ? 'Vobiz rejected the credentials.' :
    response.status === 403 ? 'Vobiz denied access to the resource.' :
    recognizedDetail || (payload?.status === 'failed' ? 'Vobiz reported message failure.' :
      response.status === 400 ? 'Vobiz rejected the request as invalid.' : 'Vobiz rejected the request.'));
  const acceptanceEvidence = Boolean(payload?.meta_message_id || payload?.provider_message_id ||
    ['accepted', 'pending', 'queued', 'sent', 'delivered', 'read'].includes(payload?.status));
  return { ...responseDiagnostics(response, payload, config), code, subcode, message,
    ...(acceptanceEvidence && { acceptanceEvidence }) };
}

function createVobiz(config, transport = fetch) {
  const accountUrl = base + encodeURIComponent(config.authId) + '/WhatsApp';
  async function request(path, method = 'GET', body, observeSend = false) {
    if (!validVobizAuthId(config.authId) || !validVobizAuthToken(config.token)) throw new VobizError(0);
    try {
      const res = await transport(accountUrl + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'X-Auth-ID': config.authId, 'X-Auth-Token': config.token, Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw new VobizError(res.status, res.headers.get('Retry-After'),
        errorDiagnostics(res, await readErrorBody(res), config));
      let result;
      try { result = res.status === 204 ? null : await res.json(); }
      catch {
        if (observeSend) throw new VobizError(res.status, null, responseDiagnostics(res, null, config));
        throw new VobizError(0);
      }
      if (!observeSend) return result;
      const message = {
        id: result?.id, meta_message_id: result?.meta_message_id, channel_id: result?.channel_id, account_id: result?.account_id,
        status: messageStatuses.has(result?.status) ? result.status : null,
      };
      const diagnostics = message.status === 'failed' ? errorDiagnostics(res, result, config) : responseDiagnostics(res, result, config);
      return { message, diagnostics };
    } catch (error) {
      if (error instanceof VobizError) throw error;
      throw new VobizError(0);
    }
  }
  const templatesPath = '/Channel/' + encodeURIComponent(config.channel) + '/Template/';
  async function list() {
    const result = await request(templatesPath);
    const items = Array.isArray(result) ? result : result?.items ?? result?.templates;
    if (!Array.isArray(items)) throw new VobizError(0);
    return items.filter(item => item && typeof item === 'object' && !Array.isArray(item));
  }
  const sync = () => request(templatesPath + 'Sync/', 'POST');
  function send(to, template) {
    if (!phonePattern.test(to) || template.category !== 'utility') throw new VobizError(400);
    return request('/Message/', 'POST', {
      channel_id: config.channel, to, type: 'template',
      template: { name: template.name, language: template.language, components: template.components },
    }, true);
  }
  return { list, sync, send };
}

function channelTemplates(config, template, registry) {
  return registry.filter(item => item.name === template.name && item.channel_id === config.channel &&
    item.waba_id === config.waba && (item.account_id === undefined || item.account_id === config.authId));
}

function registeredTemplate(config, template, registry) {
  const matches = channelTemplates(config, template, registry).filter(item => item.language === template.language);
  return matches.length === 1 ? matches[0] : null;
}

const templateStatuses = new Set(['approved','pending','pending_review','rejected','paused','disabled']);
function templateStatus(item) {
  const state = String(item?.status || '').toLowerCase();
  return templateStatuses.has(state) ? state : 'unavailable';
}

function templateReport(config, registry) {
  return Object.values(config.templates).map(template => ({
    name: template.name, language: template.language, status: templateStatus(registeredTemplate(config, template, registry)),
    eligible: Boolean(templateSpec(config, template, registry)),
  }));
}

function templateAuditReport(config, registry) {
  return Object.values(config.templates).map(template => {
    const variants = channelTemplates(config, template, registry).map(item => {
      const components = Array.isArray(item.components) ? item.components : [];
      const body = components.find(part => part?.type === 'BODY')?.text;
      const positions = typeof body === 'string' ? placeholderPositions(body) : [];
      return {
        language: typeof item.language === 'string' && /^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(item.language) ?
          item.language : 'unknown',
        status: templateStatus(item),
        bodyParameterCount: positions.length,
      };
    });
    const eligible = Boolean(templateSpec(config, template, registry));
    const compatibility = linkOriginMissing(config, template.definition) ? 'public_origin_required' : !template.definition ? 'missing_definition' :
      !registeredTemplate(config, template, registry) ? 'no_unique_language_match' :
        eligible ? 'matches_reviewed_definition' : 'review_required';
    return { name: template.name, configuredLanguage: template.language, providerVariants: variants,
      compatibility, eligible, fields: template.definition?.parameters ?? [], buttons: template.definition?.buttons ?? [] };
  });
}

function placeholderPositions(text) {
  return [...new Set([...text.matchAll(/\{\{([1-9]\d*)\}\}/g)].map(match => Number(match[1])))].sort((a, b) => a - b);
}

function linkOriginMissing(config, definition) {
  return config.linkOriginReady === false && Boolean(definition && (
    definition.parameters.includes('dashboardUrl') || (definition.buttons || []).includes('dashboard') ||
    [definition.header, definition.body, definition.footer].some(text => text?.includes(config.dashboardUrl))));
}

function templateSpec(config, template, registry) {
  const definition = template.definition;
  if (!definition || linkOriginMissing(config, definition)) return null;
  const item = registeredTemplate(config, template, registry);
  if (String(item?.status).toLowerCase() !== 'approved' || String(item.category).toUpperCase() !== 'UTILITY' ||
      !Array.isArray(item.components) || item.components.some(part => !['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(part.type))) return null;
  const bodies = item.components.filter(part => part.type === 'BODY');
  if (bodies.length !== 1 || bodies[0].text !== definition.body) return null;
  const headers = item.components.filter(part => part.type === 'HEADER');
  const footers = item.components.filter(part => part.type === 'FOOTER');
  if (headers.length !== Number(definition.header !== undefined) || footers.length !== Number(definition.footer !== undefined) ||
      (headers.length && (headers[0].format !== 'TEXT' || headers[0].text !== definition.header)) ||
      (footers.length && footers[0].text !== definition.footer)) return null;
  const supplied = placeholderPositions(definition.body);
  if (/[{}]/.test(definition.body.replace(/\{\{[1-9]\d*\}\}/g, '')) ||
      supplied.length !== definition.parameters.length || supplied.some((position, index) => position !== index + 1)) return null;
  const buttons = item.components.filter(part => part.type === 'BUTTONS');
  const actual = buttons.length === 1 ? buttons[0].buttons : [];
  const wanted = definition.buttons || [];
  if (buttons.length > 1 || !Array.isArray(actual) || actual.length !== wanted.length ||
      actual.some((button, index) => wanted[index] === 'dashboard' ?
        button.type !== 'URL' || button.url !== config.dashboardUrl :
        button.type !== 'QUICK_REPLY' || button.text !== actions[wanted[index]])) return null;
  return definition;
}

function makeTemplate(config, template, definition, appointment, replies, timeZone = config.timeZone, context = {}) {
  const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone });
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZoneName: 'short', timeZone });
  const format = (formatter, value) => Number.isSafeInteger(value) ? formatter.format(value) : undefined;
  const values = {
    patientName: appointment.patientName, bookingId: appointment.id, doctorName: appointment.doctorName,
    appointmentDate: format(date, appointment.startsAt), appointmentTime: format(time, appointment.startsAt),
    consultationType: 'Online consultation', dashboardUrl: config.dashboardUrl,
    previousAppointmentDate: format(date, context.previousStartsAt), previousAppointmentTime: format(time, context.previousStartsAt),
    previousConsultationDate: format(date, context.previousConsultationStartsAt),
    consultationDate: format(date, context.consultationStartsAt), consultationReference: context.consultationReference,
  };
  const parameters = definition.parameters.map(field => ({ type: 'text', text: values[field] }));
  if (parameters.some(item => typeof item.text !== 'string' || !item.text.trim() || item.text.length > 200 ||
      /[\x00-\x1f\x7f]/.test(item.text))) throw new VobizError(400);
  const components = parameters.length ? [{ type: 'body', parameters }] : [];
  for (const [index, action] of (definition.buttons || []).entries()) {
    if (action !== 'dashboard') components.push({ type: 'button', sub_type: 'quick_reply', index: String(index),
      parameters: [{ type: 'payload', payload: replies[action] }] });
  }
  return { name: template.name, language: { code: template.language }, category: 'utility', components };
}

module.exports = { createVobiz, VobizError, templateSpec, templateReport, templateAuditReport, makeTemplate };
