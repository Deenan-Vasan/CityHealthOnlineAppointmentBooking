'use strict';

function createBookingNotifications({ mobile, whatsapp, reminders, whatsappConfig, voiceConfig }) {
  function readiness(patient) {
    const profile = mobile.readiness(patient);
    const scheduler = reminders.operatingStatus();
    return { ...profile,
      whatsapp: { enabled: whatsappConfig.enabled, configured: Boolean(whatsappConfig.key && whatsappConfig.webhookReady &&
        whatsappConfig.token && whatsappConfig.channel), dryRun: whatsappConfig.dryRun },
      voice: { enabled: voiceConfig.enabled && !voiceConfig.emergencyStop, configured: voiceConfig.liveReady,
        dryRun: voiceConfig.dryRun },
      scheduler: { enabled: scheduler.enabled, dryRun: scheduler.dryRun },
    };
  }

  function channel(state, consent, verified) {
    if (!consent) return 'not_enabled';
    if (!verified) return 'verification_required';
    return state;
  }

  function status(appointment, plan = false) {
    const ready = readiness(appointment.patientId);
    const confirmation = whatsapp.confirmationStatus(appointment);
    const scheduled = reminders.bookingStatus(appointment.id, appointment.patientId, plan);
    function reminder(kind, isVoice = false) {
      const item = scheduled.find(job => job.kind === kind || (kind === 'reminder' && job.kind === 'followup'));
      const provider = isVoice ? ready.voice : ready.whatsapp;
      const consent = isVoice ? ready.voiceConsent : ready.whatsappConsent;
      const verified = isVoice ? ready.voiceVerified : ready.whatsappVerified;
      const state = item?.state ?? (!provider.enabled || !ready.scheduler.enabled ? 'disabled' : 'not_applicable');
      const result = ready.demo && state === 'disabled' && consent ? state : channel(state, consent, verified);
      return { state: result, ...(result === state && item && { dueAt: item.dueAt, simulated: item.simulated }) };
    }
    const recorded = ['accepted','sent','delivered','read','failed','unknown','superseded'].includes(confirmation);
    return {
      confirmation: recorded ? confirmation : channel(confirmation, ready.whatsappConsent,
        ready.demo || ready.whatsappVerified),
      reminder: reminder('reminder'), join: reminder('join'), voice: reminder('voice', true),
      confirmationCall: reminder('confirmationCall', true),
      setupIncomplete: !ready.demo && (!ready.mobileVerified || (ready.whatsappConsent && !ready.whatsappVerified)),
    };
  }

  return { readiness, status };
}

function notificationAnnouncement(status, startsAt) {
  if (!status) return 'You can view your appointment and check notification status in your dashboard.';
  const whatsapp = {
    queued: 'Your WhatsApp confirmation is queued.',
    held_for_review: 'Your WhatsApp confirmation is queued for review.',
    sending: 'Your WhatsApp confirmation is being submitted.',
    accepted: 'The messaging provider accepted your WhatsApp confirmation.',
    sent: 'Your WhatsApp confirmation was sent.',
    delivered: 'Your WhatsApp confirmation was delivered.',
    read: 'Your WhatsApp confirmation was delivered.',
    failed: 'Your WhatsApp confirmation failed.',
    unknown: 'Delivery of your WhatsApp confirmation could not be verified.',
    disabled: 'WhatsApp delivery is disabled.',
    template_pending: 'Your WhatsApp confirmation is waiting for template verification.',
    template_unavailable: 'An approved WhatsApp confirmation template is unavailable.',
    provider_unavailable: 'WhatsApp delivery is temporarily unavailable.',
    skipped: 'A WhatsApp confirmation is unavailable for this appointment.',
  };
  const defaultCallTime = startsAt - status.voice.dueAt === 30 * 60_000;
  const voice = {
    scheduled: 'An automated reminder call is planned' + (defaultCallTime ? ' for thirty minutes before your appointment' : '') +
      ', subject to attendance confirmation and delivery rules.',
    queued: 'An automated reminder call is queued, subject to attendance confirmation and delivery rules.',
    disabled: 'Automated reminder calling is disabled.',
  };
  const call = status.confirmationCall?.state;
  const simulated = [status.confirmation, status.voice.state, status.reminder.state, status.join.state, call].includes('dry_run');
  return [
    whatsapp[status.confirmation],
    call === 'scheduled' && 'An automated call to confirm your booking is planned, subject to calling hours.',
    call === 'queued' && 'An automated call to confirm your booking is queued.',
    voice[status.voice.state],
    simulated && 'Any notifications marked dry run are simulations.',
    status.setupIncomplete && 'You can complete notification setup in your patient dashboard.',
    'Your appointment is available in your dashboard.',
  ].filter(Boolean).join(' ');
}

module.exports = { createBookingNotifications, notificationAnnouncement };
