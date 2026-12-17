# WhatsApp template acceptance checklists

All seven templates use the exact approved AstroVani Utility variant in English (`en`). Before each separately authorized live test, run the read-only template audit. Check that the synthetic patient has active WhatsApp consent and that the destination exactly matches the authorized E.164 number. Use the isolated acceptance environment and signed webhook route.

For every checklist, verify the account-scoped Vobiz request uses `channel_id`, `to`, `type: template`, the approved name and `language: {"code":"en"}`, with one lowercase `body` component containing the ordered lowercase `text` parameters below. The wire request omits `template.category` and `waba_id`. Use stored appointment timestamps and the patient's reminder timezone, or the configured WhatsApp display timezone when unset. Times include the zone label. Keep MRNs, clinical content and credentials out of payloads and evidence.

For each submission, check that the originating action succeeds independently of transport. Record one outbox event and one attempt, the HTTP status and request IDs, and the distinct Vobiz and Meta identifiers. Treat an accepted or pending response as provider acceptance. Correlate signed sent, delivered and read receipts, when available, and check the same state on the patient dashboard. Verify handset receipt and that duplicate callbacks or repeated worker ticks do not cause another send. A rejected or uncertain demo submission requires review before any further action.

## cityhealth_appointment_confirmation

- **Prerequisites** — Approve a fresh transactional window and use an authorized synthetic HealthBook patient.
- **Trigger** — Commit a new booking after explicit verbal confirmation. Verify that failed or repeated booking requests do not create a second notification.
- **Ordered parameters (6)** — Patient display name, Booking ID, doctor name, appointment date, appointment time with timezone, consultation type.
- **Delivery evidence** — Match the dashboard booking and voice-confirmed details to handset and signed receipt evidence. This template already passed live automatic acceptance.

## cityhealth_appointment_rescheduled

- **Prerequisites** — Approve a fresh transactional window for a new test. The existing held event requires separate approval of its exact preview and masked destination while still eligible.
- **Trigger** — Commit a slot change from the patient dashboard. Verify suppression of the obsolete reminder and one new reminder revision. Re-selecting the current slot should create no new event.
- **Ordered parameters (8)** — Patient display name, Booking ID, doctor name, previous appointment date, previous appointment time with timezone, new appointment date, new appointment time with timezone, consultation type.
- **Delivery evidence** — Match the old values to persisted slot history and the new values to the current dashboard. Verify the same Booking ID on the message and both dashboards.

## cityhealth_appointment_cancelled

- **Prerequisites** — Approve a fresh transactional window and select an authorized synthetic appointment eligible for cancellation.
- **Trigger** — Commit the cancellation. Verify pending future reminders for the booking cannot dispatch.
- **Ordered parameters (6)** — Patient display name, Booking ID, doctor name, cancelled appointment date, cancelled appointment time with timezone, consultation type.
- **Delivery evidence** — Match the final slot on the message to the cancelled booking history and confirm the dashboard shows the cancelled state and receipt.

## cityhealth_appointment_reminder

- **Prerequisites** — Obtain separate approval for scheduled WhatsApp testing. Use a verified, consenting destination, sufficient booking lead time and an eligible local dispatch window.
- **Trigger** — 24 hours before the current appointment. Verify no early send and no send from an invalidated revision after rescheduling or cancellation.
- **Ordered parameters (6)** — Patient display name, Booking ID, doctor name, appointment date, appointment time with timezone, consultation type.
- **Delivery evidence** — Check that the scheduler handoff and signed receipt belong to the current appointment revision.

## cityhealth_consultation_join

- **Prerequisites** — Configure a permanent authorized HTTPS dashboard origin and obtain separate approval for scheduled WhatsApp testing. Use a verified, consenting destination and an online booking.
- **Trigger** — 15 minutes before the current online consultation, within its eligible dispatch window.
- **Ordered parameters (6)** — Patient display name, Booking ID, doctor name, appointment date, appointment time with timezone, authenticated dashboard URL.
- **Delivery evidence** — Verify the link points to the authorized dashboard, requires sign-in and contains no RTC credential. Match the signed receipt to the current booking.

## cityhealth_consultation_summary

- **Prerequisites** — Configure a permanent authorized HTTPS dashboard origin and obtain separate approval for live summary testing. Use a completed synthetic consultation and a verified, consenting destination.
- **Trigger** — The assigned doctor approves the summary. Verify that completion and draft edits produce no send.
- **Ordered parameters (6)** — Patient display name, Booking ID, doctor name, consultation date in the selected timezone, consultation reference, authenticated dashboard URL.
- **Delivery evidence** — Match the reference to the completed consultation. Verify the WhatsApp text contains no summary contents and the authenticated dashboard enforces access.

## cityhealth_followup_reminder

- **Prerequisites** — Obtain separate approval for scheduled WhatsApp testing. Use a verified, consenting destination and a follow-up booking linked to an owned completed consultation.
- **Trigger** — 24 hours before the follow-up appointment. Verify that the normal appointment reminder is suppressed for the same follow-up and cancellation suppresses future sends.
- **Ordered parameters (7)** — Patient display name, follow-up Booking ID, doctor name, follow-up date, follow-up time with timezone, consultation type, previous consultation date in the same timezone.
- **Delivery evidence** — Match the follow-up ID and prior consultation date to their distinct records and verify only the follow-up reminder reaches the handset.

## Revised scheduler policy

| Notification | Required trigger |
| --- | --- |
| WhatsApp appointment confirmation | Immediately after a successful booking commit |
| AI PSTN confirmation call | One minute after booking |
| WhatsApp reschedule | Immediately after a successful reschedule commit |
| WhatsApp cancellation | Immediately after a successful cancellation commit |
| AI PSTN reminder call | 30 minutes before the appointment |
| WhatsApp consultation join | 15 minutes before the appointment |
| WhatsApp consultation summary | After doctor approval |
| WhatsApp follow-up reminder | 24 hours before the follow-up appointment |

Keep the standard 24-hour WhatsApp appointment reminder off by default and retain its approved template for optional use. Consultation join and summary delivery require a permanent authorized HTTPS dashboard origin. Scheduled WhatsApp and AI PSTN calls require separate live approval.
