'use strict';

const { actions, phonePattern } = require('../config/whatsapp');
const base = 'https://api.vobiz.ai/api/v1/Account/';

class VobizError extends Error {
  constructor(status, retryAfter) {
    super('Vobiz request failed.');
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

function createVobiz(config, transport = fetch) {
  const accountUrl = base + encodeURIComponent(config.authId) + '/WhatsApp';
  async function request(path, method = 'GET', body) {
    try {
      const res = await transport(accountUrl + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'X-Auth-ID': config.authId, 'X-Auth-Token': config.token, Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) throw new VobizError(res.status, res.headers.get('Retry-After'));
      return res.status === 204 ? null : await res.json();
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
      channel_id: config.channel, waba_id: config.waba, to, type: 'template', template,
    });
  }
  return { list, sync, send };
}

function registeredTemplate(config, template, registry) {
  const matches = registry.filter(item => item.name === template.name && item.language === template.language &&
    item.channel_id === config.channel && item.waba_id === config.waba &&
    (item.account_id === undefined || item.account_id === config.authId));
  return matches.length === 1 ? matches[0] : null;
}

function templateReport(config, registry) {
  const statuses = new Set(['approved','pending','pending_review','rejected','paused','disabled']);
  return Object.values(config.templates).map(template => {
    const item = registeredTemplate(config, template, registry);
    const state = String(item?.status || '').toLowerCase();
    return { name: template.name, language: template.language, status: statuses.has(state) ? state : 'unavailable',
      eligible: Boolean(templateSpec(config, template, registry)) };
  });
}

function templateSpec(config, template, registry) {
  const definition = template.definition;
  if (!definition) return null;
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
  const supplied = [...new Set([...definition.body.matchAll(/\{\{([1-9]\d*)\}\}/g)].map(match => Number(match[1])))].sort((a, b) => a - b);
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

function makeTemplate(config, template, definition, appointment, replies, timeZone = config.timeZone) {
  const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone }).format(appointment.startsAt);
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
    timeZone }).format(appointment.startsAt);
  const values = { patientName: appointment.patientName, bookingId: appointment.id, doctorName: appointment.doctorName, appointmentDate: date,
    appointmentTime: time, consultationType: 'Online consultation', dashboardUrl: config.dashboardUrl };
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

module.exports = { createVobiz, VobizError, templateSpec, templateReport, makeTemplate };
