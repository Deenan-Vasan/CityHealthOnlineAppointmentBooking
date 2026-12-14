# CityHealth AI v2

Phase 3 adds a responsive homepage and searchable doctor directory, a review-and-confirm reservation flow, and role-based patient and doctor dashboards. The app continues to use vanilla JavaScript, Express, and SQLite. Use synthetic patients, doctors, and appointment information only.

## Interface and access

- The public homepage at `/` uses `index.html` and `css/portal.css`. The hero is original generated editorial imagery. The public directory only returns active doctor display names, specialties, and available start times. It does not return appointment IDs or reservation slot IDs.
- `/dashboard` checks the HttpOnly session on the server and returns a private, non-cacheable page for patients and doctors. Signed-out visitors are redirected to sign-in. The client rechecks the session before displaying records and clears them on expiration or sign-out. Administrators use the existing provisioning APIs and have no clinical dashboard.
- Patients see upcoming appointments, history, Booking IDs and assigned doctors. In the private profile area they can view their MRN and update their display name. Doctors see their own specialty, today's assigned appointments, future consultations, and history. The doctor dashboard does not request the patient record API.
- `js/portal.js` handles discovery and navigation. `js/appointments.js` handles both manual reservations and HealthBook AI proposals. `js/dashboard.js` renders role-scoped records and lifecycle actions. User-controlled strings are inserted as text.
- The reservation form has a separate review step. Only the explicit confirmation sends the selected persisted slot ID. A conflict reloads the current available times. Successful responses show the Booking ID returned by the server.
- `js/time.js` defaults to the browser's IANA timezone and stores only the selected display timezone in local storage. The dashboard, booking review, and live voice calendar display localized dates with offsets. UTC storage and the UTC API contract are unchanged. Date searches fetch the surrounding UTC days, then filter by the selected local date to handle midnight and daylight-saving transitions.
- Appointment details show the consultation window and current status. The join action rechecks the appointment on the server, then opens the Phase 4 device check and RTC room. The assigned attending doctor can complete an eligible consultation after confirmation.

Hero asset `assets/cityhealth-consultation.jpg` was generated with built-in ImageGen. Generation prompt:

> Use case: photorealistic-natural. Original editorial healthcare website hero photo, landscape 4:3, no text. An Indian woman doctor in her late thirties wearing a white coat over dark teal scrubs, listening warmly to an adult patient in a cream knit top seen in soft profile from behind, during an ordinary conversation in a bright contemporary clinic. Medium shot, people are centered with the doctor on the right half and patient on the left, faces in upper middle, natural handheld documentary feel. Daylight through frosted windows, soft warm neutral walls, understated teal and sage accents. Authentic expressions, natural hands, clean photographic detail, professional yet welcoming. No visible patient records, no identifiers, no logos, no lettering or watermark.

## Local setup

Use Node.js 22.13 or newer. The development database uses Node's built-in SQLite adapter.

```sh
npm ci
cp .env.example .env
npm run db -- migrate
npm start
```

Open http://localhost:3000. Use `npm run dev` to restart on source changes. Startup applies versioned migrations in `backend/db/migrations/` and opens the file at `CITYHEALTH_DATABASE_PATH`. The default is `data/cityhealth.sqlite`. Keep the database and its SQLite journals outside web-serving paths and out of Git. The server allows only explicitly listed browser assets. Tests create their own temporary database and never use the development database.

### Provision accounts

Bootstrap the first administrator locally. Enter a unique password of at least 16 characters through a non-echoing prompt in Bash or zsh.

```sh
read -rs cityhealth_admin_password
printf '%s' "$cityhealth_admin_password" | npm run db -- bootstrap-admin my-admin 'CityHealth Administrator'
unset cityhealth_admin_password
```

Administrators provision users via `POST /api/admin/accounts` and enable or disable accounts via `POST /api/admin/accounts/:id/active`. Doctor provisioning requires a specialty ID from `GET /api/specialties`. There is no public registration. Passwords are stored as scrypt hashes. Users can change their own password through `POST /api/auth/password` after verifying their current password. Account disabling and password changes revoke sessions. Local operator commands and account APIs use the same database.

A patient can update their display name and view their own MRN through the authenticated profile API. An MRN is generated once and belongs to the persistent patient identity. It never appears in bookings, public URLs, audit events, or messaging templates. Administrators manage accounts and schedules without clinical record access.

### Synthetic demo and Phase 1 migration

Use a local development database. The demo creates `synthetic-patient`, `synthetic-doctor-general`, a second synthetic directory entry, and upcoming UTC slots. The seed command reads separate passwords for the first two accounts and leaves existing passwords intact.

```sh
read -rs cityhealth_demo_patient_password
read -rs cityhealth_demo_doctor_password
printf '%s\n%s\n' "$cityhealth_demo_patient_password" "$cityhealth_demo_doctor_password" | npm run db -- seed
unset cityhealth_demo_patient_password cityhealth_demo_doctor_password
```

To migrate existing **synthetic development** accounts, set `CITYHEALTH_ACCOUNTS_JSON` to the Phase 1 account array and run `npm run db -- import-development`. It preserves IDs, roles, usernames, and hashes, gives imported patients new MRNs and doctors the default general specialty, and rejects conflicting identities. It does not change existing credentials. Remove the environment variable after a successful import. Server startup uses the database accounts directly. Seeding and development imports are disabled when `NODE_ENV=production`.

## Reservations and consultations

1. Sign in as a patient. Choose a specialty, doctor, local date, and currently available slot. A live HealthBook AI call can propose a slot, which the website validates against fresh availability before the patient confirms.
2. The server reserves the slot, records status history, and creates the consultation in one write transaction. A unique constraint blocks double booking by slot and another blocks simultaneous appointments for one patient. The server returns the `CH-…` Booking ID only after committing. This identifier is distinct from the MRN and gives no access by itself.
3. Patients and assigned doctors can see their bookings. Patients can reschedule before the appointment begins. Both participants can cancel before the scheduled start if the consultation has not started. Rescheduling keeps the Booking ID and creates a new channel, participant roster, and grant scope. The old room is cancelled and cannot renew tokens.
4. The patient and assigned doctor can join from ten minutes before the scheduled time until the slot ends, subject to the appointment status. Both may publish audio and opt in to camera video. Each receives an RTC-only AccessToken2 bound to a server-generated channel and numeric UID. The database also reserves distinct agent and avatar identities. Consultation join does not start an AI agent, capture transcripts, or enable scribing.
5. The room starts scheduled, becomes ready in the join window, and becomes in progress once both participants report joining. The assigned attending doctor can mark an active consultation complete. At the slot end, an in-progress call becomes completed and an unstarted call becomes no-show. Read and join operations reconcile elapsed rooms against the stored timestamps. Join and leave reports are client-reported activity, so they are not independent provider evidence of attendance.
6. Renewal requires the session cookie, the opaque consultation grant, current appointment ownership, and a still-open room. Grants are stored as hashes, bound to the sign-in session, and expire in two minutes or at session/slot expiry. Logout, cancellation, rescheduling, and completion stop further renewal. Tokens already issued to Agora may remain usable until their short expiry. After a server restart, sign in again. The database preserves rooms and lifecycle. A prior active grant can block another join attempt for up to two minutes.

[Agora AccessToken2](https://docs.agora.io/en/realtime-media/rtc/build/authenticate-users/deploy-token-server) · [Web RTC SDK](https://api-ref.agora.io/en/video-sdk/web/4.x/interfaces/iagorartcclient.html) · [Conversational AI v2 join](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/join)

## Doctor–patient consultation

### Architecture and pre-join

Open the assigned appointment from the patient or doctor dashboard and choose **Join consultation**. The dashboard fetches fresh appointment details, including the assigned doctor, booking reference, scheduled time, and whether the window is open. The device check shows this information without requesting a grant or activating devices.

- Choose **Test microphone** to request browser audio permission and see the input meter. The meter measures the local input without playing it back.
- Choose **Preview camera** to request video permission and see a local self-view. The input selectors use browser device enumeration. Browsers may hide device names until the user grants permission.
- Switch inputs with the selectors. A previously enabled but currently muted or disabled input applies the selection when turned back on. Turn the camera off for audio-only participation. You may also enter with both devices off and enable them individually in the room.
- Only **Join consultation** requests the appointment grant. **Back to appointments**, **Leave consultation**, sign-out, and page navigation release the local tracks. During the call, **Mute microphone** stops sending audio with the Agora microphone track’s `setMuted` method. It can still hold the device until exit. Camera off uses `setEnabled(false)`, and in-call device changes use `setDevice`.

`js/consultation.js` renders the device check and call UI. `js/consultation-rtc.js` owns the existing Agora Web SDK **4.24.3** client, tracks, subscriptions, device listeners, and timers. It publishes the chosen tracks and subscribes only to the server-assigned peer UID. Audio and video events are independent. The connection indicator follows Agora client and media reconnection events, and peer presence follows Agora events for that UID. The duration shows time since the current browser joined. It is not a clinical record. A transient interruption keeps the existing channel and UID while Agora reconnects. A terminal failure returns the user to an explicit device-check retry. [Agora Web RTC client reference](https://api-ref.agora.io/en/video-sdk/web/4.x/interfaces/iagorartcclient.html) · [Agora local track reference](https://api-ref.agora.io/en/video-sdk/web/4.x/interfaces/ilocaltrack.html)

### Authorization and renewal

The existing appointment endpoints are `POST /api/appointments/:bookingId/consultation/join`, `/renew`, and `/events`. They enforce the signed-in participant, room state, and join window on the server. A participant can hold one active grant, including across tabs with the same sign-in. A previous grant may block a rejoin for up to two minutes if the browser could not deliver its leave event.

Responses contain two deadlines. `grantExpiresAt` applies to the opaque CityHealth grant used for renewals and authorized lifecycle reports. `rtcExpiresAt` describes the signed Agora AccessToken2 lifetime, rounded down to whole seconds. Both are capped at two minutes and by the room and sign-in expiry. The browser uses `serverTime` to translate the deadlines onto a monotonic local timer. The early timer and Agora expiry callback share one renewal request and call `renewToken` on the existing client. An interrupted request can retry within the known deadline. Revocation, room closure, and token expiry stop the media session. A token already issued to Agora can remain valid until its short expiry even after CityHealth has revoked renewal. [Agora AccessToken2](https://docs.agora.io/en/realtime-media/rtc/build/authenticate-users/deploy-token-server)

A successful SDK join and any requested publishing are followed by the authenticated, client-reported `joined` event. Both authorized client reports move a ready room to in progress. A patient leaving releases their grant and does not complete the appointment. The attending doctor must use **Complete consultation**, then **Confirm completion**. The app displays completion after the server accepts it. Elapsed rooms reconcile on access to completed or no-show as appropriate. Client-reported attendance is not independent Agora attendance evidence.

Consultations send audio and video only to the authorized Agora room. They do not start the separate HealthBook AI service, avatars, transcription, recording, or a scribe. The interface uses only the authorized appointment fields. MRNs remain on the patient profile. RTC tokens and consultation grants stay in browser memory and are not logged or put in URLs.

### Two-browser manual smoke test

Use a supported WebRTC browser, such as current Chrome, Edge, Firefox, or Safari, and HTTPS or localhost. Allow camera and microphone prompts only for the synthetic test. Mobile screen sizes were checked in Chrome at emulated widths. Real-device interoperability and live Agora media still require verification.

1. Configure `AGORA_APP_ID` and `AGORA_APP_CERTIFICATE` for a token-enabled test project. Run `npm run db -- seed` with separate synthetic passwords, then `npm start`. Keep provider credentials out of source and test logs.
2. In two independent browser profiles, sign in as `synthetic-patient` and `synthetic-doctor-general`. Book one of that doctor's upcoming slots. Refresh both dashboards within ten minutes of the start time.
3. Open the device check from each dashboard. Verify that permissions are requested only after a device button is clicked. Test the microphone meter, camera preview, device selection, and cancelling the device check.
4. Join the same Booking ID in both profiles. With headphones or separated devices, verify both directions of audio and video. On one side turn the camera off and back on, mute and unmute the microphone, and switch devices if available.
5. Remain connected for at least 100 seconds with time remaining in the slot. Confirm the renewal request succeeds without an AV interruption. If practical, briefly interrupt one participant's network and confirm a recovery on the same room. Leave from the patient browser and check that it releases the devices and that the appointment has not been marked completed.
6. On the doctor side, choose **Complete consultation** and confirm. Check both dashboards for the completed state. Never copy a token, request body, or grant from browser tools into a report.

| Symptom | Check |
|---|---|
| Join is unavailable | Use the assigned account, refresh the dashboard, and verify the appointment window and test Agora configuration. |
| Permission is denied or a device is missing | Check site permissions and OS settings. Close other apps that hold the device, choose another input, or join with video off. |
| The peer is present with no sound | Check their microphone status and use **Play remote audio** if autoplay was blocked. |
| The connection is interrupted | Allow the reconnect indicator to clear. If access expires, return to the dashboard, refresh, and reopen the device check. |
| Rejoin reports an active grant | Close the other tab or sign-in session, or allow the previous short lease to expire. |
| Duplicate audio on one computer | Use headphones or mute one test browser while checking the other direction. |

## REST endpoints

Authenticated requests use the opaque session cookie. JSON mutations use `Content-Type: application/json` and `X-CityHealth-Request: 1`. Date ranges are UTC `YYYY-MM-DD` with an exclusive end. Times in API responses are epoch milliseconds unless otherwise specified.

| Endpoints | Access and inputs |
|---|---|
| `POST /api/auth/login`, `GET /api/auth/session`, `POST /api/auth/logout`, `POST /api/auth/password` | Sign in, inspect own session, sign out, and change own password with `currentPassword` and `newPassword`. |
| `GET /api/patients/me`, `GET /api/patients/me/record`, `POST /api/patients/me` | Own patient profile. The record endpoint includes the internal MRN. POST accepts `name`. |
| `POST /api/admin/accounts`, `POST /api/admin/accounts/:id/active` | Administrator only. Create with `username`, `displayName`, `role`, `password`, and `specialty` for doctors. Change activation with `active`. |
| `GET /api/public/directory?specialty=general`, `GET /api/public/doctors/:id/availability?from=…&to=…` | Public, read-only discovery. Availability returns unbooked start times without reservation identifiers. |
| `GET /api/doctors/me` | Assigned account's own doctor profile and specialty. |
| `GET /api/specialties`, `GET /api/directory?specialty=general`, `GET /api/doctors/:id/availability?from=…&to=…` | Authenticated catalog. The original `GET /api/doctors` remains the public Phase 1 adapter. |
| `POST /api/admin/doctors/:id/availability` | Administrator adds a `times` array of UTC epoch-millisecond starts on half-hour boundaries. Each slot lasts 30 minutes. |
| `POST /api/appointments`, `GET /api/appointments`, `GET /api/appointments/:bookingId` | Patient books with `slotId`. Only the assigned patient and doctor can view the corresponding appointment and its history. |
| `POST /api/appointments/:bookingId/cancel`, `POST /api/appointments/:bookingId/reschedule` | Assigned patient or doctor can cancel. Assigned patient can reschedule with a new `slotId`. |
| `GET /api/appointments/:bookingId/consultation` | Assigned participants inspect consultation status and join window. |
| `POST /api/appointments/:bookingId/consultation/join`, `/renew`, `/events` | Assigned participants obtain a grant, renew with `grant`, and submit `joined` or `left` with the grant. The attending doctor can submit `completed`. |
| `/api/token`, `/api/agent/*` | Existing authenticated voice-assistant routes. Separate from consultation grants. |

## Configuration and production considerations

| Variable | Purpose |
|---|---|
| `CITYHEALTH_DATABASE_PATH` | Optional SQLite path. Defaults to `data/cityhealth.sqlite`. |
| `CITYHEALTH_ACCOUNTS_JSON` | Optional input to the explicit synthetic account migration command. |
| `HOST`, `PORT`, `NODE_ENV`, `ALLOWED_ORIGINS`, `SESSION_COOKIE_SECURE` | Bind and session settings. Production requires HTTPS origins and secure cookies. The local HTTP default binds to loopback. |
| `AGORA_APP_ID`, `AGORA_APP_CERTIFICATE` | Required for consultation and booking RTC. Enable token authentication for the Agora project. |
| `AGORA_CUSTOMER_ID`, `AGORA_CUSTOMER_SECRET`, `OPENAI_API_KEY`, `MURF_API_KEY`, `MURF_VOICE_ID`, `ANAM_API_KEY`, `ANAM_AVATAR_ID` | Required for the Phase 1 live voice assistant and its existing GPT-4o, Murf, and Anam pipeline. |
| `AGORA_API_BASE`, `ANAM_AVATAR_RTC_UID` | Optional live voice settings. The avatar's configured ID is reserved alongside the other RTC identities. |

Sessions, Phase 1 voice-room grants, and API rate limits remain single-process. The repositories keep SQLite, transactions, and migrations behind the storage boundary. A PostgreSQL adapter will need equivalent foreign keys, partial unique indexes, locking and conflict handling. Use a shared session and rate-limit store for multiple app instances. Operational work includes access review, backups, audit retention, account recovery, and provider privacy review before using real patient data. This phase does not include reminders, payments, clinical notes, or AI scribing.

The tracked `CityHealthOnlineAppointmentBooking-main/` directory remains a legacy duplicate. The active server does not serve it. Remove it only after confirming every deployment starts the top-level app. The provenance of its old fixtures remains unverified.

## Testing

```sh
npm test
npm audit
```

Tests use synthetic users, temporary databases, locally signed token fixtures, browser RTC mocks, and mocked Agora REST. The Phase 3 suite covers dashboard authorization, discovery filters, local-day conversion including DST, cancellation and rescheduling interactions, consultation visibility, and session expiry. Phase 3 browser smoke checks used isolated Chromium at 1440×900, 820×1024, and 390×844 with a synthetic database. They covered keyboard focus, discovery, explicit confirmation, timezone changes, both dashboards, rescheduling, cancellation, sign-out, the voice demo, consultation availability, and session expiry. For a live verification, use a token-enabled Agora project and two synthetic identities in separate browser sessions. Verify microphone and camera behavior, join and renewal through the actual Agora network, and Phase 1 voice booking with valid provider credentials.

## Phase 5 — Optional clinical scribe

The scribe is off by default. Joining or remaining in an RTC call never grants consent. After joining, each participant can open **Optional clinical scribe**, read the notice, and choose **Consent to transcription and AI drafting** or **Decline**. Both participants must give current, versioned affirmative consent and have active consultation grants. Declining leaves the call available. Either participant can withdraw during the call. The application revokes transcript intake immediately, initiates provider stop, and retries until provider stop is confirmed. The assigned doctor can also stop transcription without withdrawing consent. Hiding live captions only changes the viewer’s display.

### Deployment and provider setup

Enable Real-Time Speech-to-Text on the Agora project that hosts the consultation RTC channel. Use its App ID, App Certificate, and REST customer credentials. Set `CITYHEALTH_SCRIBE_ENABLED=true`, supply a unique 32-byte encryption key as 64 hexadecimal digits in `CITYHEALTH_CLINICAL_KEY`, and set `CITYHEALTH_SCRIBE_OPENAI_KEY` to the designated clinical API project’s key. It falls back to the existing `OPENAI_API_KEY` when blank. The other booking, avatar, and TTS services retain their own configuration. Keep the key separate from the database and its backups.

| Setting | Default or purpose |
|---|---|
| `AGORA_API_BASE` | The scribe uses `https://api.agora.io` |
| `AGORA_STT_LANGUAGES` | `en-US` with up to four comma-separated Agora-supported language tags |
| `CITYHEALTH_SCRIBE_MODEL` | `gpt-4o-2024-08-06` or a compatible Chat Completions Structured Outputs model |
| `CITYHEALTH_SCRIBE_TIMEOUT_MS` | `15000` per provider request |
| `CITYHEALTH_TRANSCRIPT_DAYS` | `7` for finalized transcript and unapproved revisions |
| `CITYHEALTH_SUMMARY_DAYS` | `90` for approved summaries and their approved revision content |

Store environment settings in a secret manager for deployments. Serve the app and media permissions over HTTPS. For clinical use, configure restricted encrypted volumes and backups, a documented key-rotation and deletion procedure, authenticated appointment provisioning, clinical content monitoring that excludes payloads, and organizational governance over access, retention, residency, and provider contracts. Confirm whether Agora's service, deployment region, and contract are appropriate for the data. OpenAI requests use `store: false`. Verify the account-level retention settings and applicable contract independently. OpenAI requires an executed BAA and eligible configuration for U.S. HIPAA-regulated PHI. Deploy and verify with synthetic consultations before using any real patient information. [Agora RTC security](https://docs.agora.io/en/realtime-media/rtc/reference/security) · [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data) · [OpenAI BAA guidance](https://help.openai.com/en/articles/8660679-getting-a-business-associate-agreement-for-the-openai-api)

### Task lifecycle and transcript delivery

The backend uses Agora Real-Time STT **7.x** via `/api/speech-to-text/v1/projects/{appId}` with Basic authentication. A dedicated RTC publisher UID is distinct from both participants, the booking agent, and the avatar. The backend scopes its RTC token to the appointment room and deadline. Agora subscribes only to the assigned patient and doctor UIDs. The adapter starts with `POST /join`, queries `GET /agents/{agentId}`, stops with `POST /agents/{agentId}/leave`, and uses `GET /agents` filtered by room to reconcile a lost start response. The job is reserved transactionally before contacting Agora, and its provider ID and lifecycle state are persisted. [Agora v7 start](https://docs.agora.io/en/api-reference/api-ref/speech-to-text/join) · [Agora v7 agent list](https://docs.agora.io/en/api-reference/api-ref/speech-to-text/list)

Agora emits **gzip-compressed JSON** via the Web RTC `stream-message` event. Browsers filter by the allocated STT publisher UID, decode each `transcript.results[]` segment, and distinguish interim captions from finalized text. The attending doctor’s browser relays finalized packets using its authenticated, session-bound consultation grant. The backend maps speaker UIDs to the persisted participant IDs, validates bounds and format, and stores finalized segments separately by speaker and provider task. Retransmissions are deduplicated and delivery order may differ from transcript order. The existing voice-booking data stream is independent. [Agora caption format](https://docs.agora.io/en/realtime-media/speech-to-text/build/process-transcription-data/parse-data)

Durable transcripts are client-relayed and can miss packets during disconnection, unsupported browser decompression, or immediate completion. The server cannot independently verify that a relayed packet came from Agora. A verified server-side receiver and validation of end-to-end packet delivery are needed if the deployment requires independently authenticated or complete transcripts. Use current Chrome, Edge, Firefox, or Safari builds with Web RTC and `DecompressionStream('gzip')` support. The ordinary call can continue when captions or scribing fail.

Run one CityHealth process per SQLite database for scribe reconciliation. The worker checks deadlines and grants, stops tasks when a participant leaves or signs out or the appointment concludes, and attempts to stop persisted or orphaned tasks on restart. Keep Agora credentials available until pending stops are confirmed. If the Agora control API is unreachable, browser intake stops immediately but provider-side transcription can continue until Agora receives the stop or the service RTC access expires. Keep the feature off until the live data and stop path have been verified.

### Review, access, and retention

Once the consultation is completed, **Consultation notes** opens the assigned doctor’s review panel. Generate a draft from the finalized transcript or write a doctor revision manually. The model proposes full, speaker-attributed excerpts. CityHealth verifies them against the source segments and discards unsupported excerpts, including patient quotes offered as clinical findings, assessment, plan, or follow-up. Empty fields show **Not documented**. The doctor must check misrecognition, gaps, uncertainty, and flags, save a revision, and separately confirm approval. Saved revision numbers detect concurrent edits. Patients see pending review or an approved summary and can download a plain-text copy. They have no transcript or unapproved draft access. Approval creates a metadata-only internal event that Phase 6 can consume for eligible WhatsApp recipients.

Migration `002-clinical-scribe.sql` adds consent history, provider tasks, finalized segments, revisions, approvals, approved summaries, clinical access events, and an internal outbox. Transcript and note content is sealed with AES-256-GCM before SQLite storage. Withdrawal deletes retained transcript and unapproved revisions for that consultation and cancels outstanding draft generation. An already approved summary remains subject to its own retention period. The worker removes expired content and outbox payloads. Non-content task, consent, approval, and access metadata remains for audit. Locally deleted content may remain in encrypted backups until their retention expires. Provider data already received and files downloaded by patients are subject to separate retention controls.

| Method | Authenticated appointment endpoint suffix | Access |
|---|---|---|
| GET | `/scribe` | Patient and assigned doctor |
| POST | `/scribe/consent` | Only the participant making their own choice |
| POST | `/scribe/stop`, `/scribe/retry`, `/scribe/segments` | Assigned doctor with an active grant for segment intake |
| GET | `/documentation` | Assigned doctor with an optional `revision` query |
| POST | `/documentation/generate`, `/documentation/revisions`, `/documentation/approve` | Assigned doctor |
| GET | `/summary` | Owning patient for an approved, unexpired summary |

### Verification and troubleshooting

- Run `npm test` for the synthetic provider, API authorization, lifecycle, storage, and review tests. Run `npm audit` and JavaScript syntax checks.
- Run `node scripts/phase5-browser.js` with Playwright Core available through `CITYHEALTH_PLAYWRIGHT` and an installed Chromium executable specified by `CITYHEALTH_CHROME`. The test creates an isolated local server and synthetic accounts and mocks RTC, STT, and OpenAI.
- For the live smoke test, follow the Phase 4 two-browser setup with synthetic accounts. Enable the scribe, join both roles, and confirm neither join nor one acceptance starts STT. Decline once and verify that RTC continues. Accept with both users, speak separate synthetic phrases, and compare both labels, live captions, and the finalized transcript. Toggle captions independently. Test withdrawal in a separate booking and verify the Agora task actually stops, transcript rows disappear, and video continues. Reopen the server with a synthetic task in progress and verify it is closed by reconciliation.
- Complete another synthetic call, generate and edit a note as the assigned doctor, then confirm approval. Verify the patient sees the approved summary only after approval and a different authenticated patient or doctor cannot retrieve it.
- If the scribe does not start, verify valid grants, both decisions, the official Agora project service toggle, supported languages, and Agora REST access. If captions display but segments do not appear in the review panel, verify the assigned doctor’s browser can decompress gzip and can reach the authenticated segment endpoint. If generation fails, verify the OpenAI model and project configuration or save a doctor revision.

## Phase 6 — WhatsApp appointment notifications

WhatsApp notifications are off by default. CityHealth queues appointment confirmations, reschedules, cancellations, and doctor-approved summary alerts in SQLite. The notification worker checks current appointment eligibility, consent, verified destination, and the approved Utility template before sending. Approved-summary alerts only direct the patient to the authenticated dashboard. Booking, RTC, and clinical approval continue independently of WhatsApp delivery.

### Vobiz setup

1. In Vobiz, connect the clinic’s WhatsApp Business channel to its Meta WhatsApp Business Account (WABA). Obtain the channel UUID, numeric WABA ID, numeric Meta phone-number ID, and clinic WhatsApp number. Use the same channel and WABA for templates and webhooks. [Vobiz channel quickstart](https://www.vobiz.ai/docs/whatsapp/getting-started/quick-start)
2. Configure `VOBIZ_AUTH_ID` and `VOBIZ_AUTH_TOKEN` on the backend. CityHealth sends them in `X-Auth-ID` and `X-Auth-Token`. The messaging adapter uses `https://api.vobiz.ai/api/v1/messaging`, with `POST /messages` for approved template messages and `GET /channels/{channelId}/templates` and `POST /channels/{channelId}/templates/sync` for template status. [Vobiz messaging integration reference](https://github.com/vobiz-ai/Agent-Skills/blob/main/skills/vobiz-whatsapp/SKILL.md) · [Vobiz send payload](https://www.vobiz.ai/docs/whatsapp/api/send-message) · [Vobiz template status fields](https://www.vobiz.ai/docs/whatsapp/api/templates)
3. Register `https://your-cityhealth-origin/webhooks/whatsapp` in Vobiz and select `message.inbound` and `message.status`. Set the subscription’s secret as `VOBIZ_WHATSAPP_WEBHOOK_SECRET`. The receiver authenticates the exact raw bytes using the hex `X-Webhook-Signature` HMAC-SHA256 and compares the digest in constant time. It checks the event envelope, account, WABA, and Meta phone-number ID, deduplicates the event UUID, and acknowledges processed callbacks. Use the application subscription setup in the Vobiz console. [Vobiz outbound webhook setup](https://www.vobiz.ai/docs/whatsapp/webhooks) · [Vobiz event payloads](https://www.vobiz.ai/docs/whatsapp/webhooks/events)
4. Set `CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN` to the clinic’s HTTPS application origin and `CITYHEALTH_WHATSAPP_DATA_KEY` to a separate key of 32 random bytes represented by 64 hex digits. Retain the key securely while encrypted contacts exist. Set the appointment display time zone with `CITYHEALTH_WHATSAPP_TIME_ZONE` (default `Asia/Kolkata`). Use dry-run mode first. Treat the provider account as unverified until an authorized tenant smoke test passes.

### Template setup and variable mapping

Each template has a configurable language (default `en_US`). Configure `CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS` as a JSON object keyed by the exact template name. Each entry has the provider’s exact reviewed `body`, an ordered `parameters` array that maps directly to `{{1}}`, `{{2}}`, and so on, optional static `header` and `footer`, and a `buttons` array in the provider’s order. Use only approved Utility templates on the configured WABA and channel. The worker verifies status and compares components before sending. Administrators can query or synchronize approval with the authenticated endpoints below. Until the organization provides and approves its template definitions, live notifications for those templates are blocked. This checkout has no reviewed tenant definitions or verified live approvals.

| Template | Use |
|---|---|
| `cityhealth_appointment_confirmation` | New appointment |
| `cityhealth_appointment_reminder` | Durable reminder definition for later scheduling |
| `cityhealth_consultation_join` | Durable reminder with an authenticated dashboard route |
| `cityhealth_appointment_rescheduled` | Updated time and doctor if applicable |
| `cityhealth_appointment_cancelled` | Cancelled appointment |
| `cityhealth_consultation_summary` | Generic approval alert with an authenticated dashboard route |
| `cityhealth_followup_reminder` | Durable post-consultation reminder definition |

Available variables are `bookingId` (reference only), `doctorName`, `appointmentDate`, `appointmentTime`, `consultationType` (fixed to online consultation), and `dashboardUrl`. CityHealth omits patient names, MRNs, medical details, raw clinical notes, and session or RTC credentials. The approved-summary template may use only the dashboard URL variable. Approved buttons may use `confirm`, `reschedule`, `cancel` as quick-reply actions or `dashboard` as a static HTTPS button pointing to `/dashboard`. Interactive templates must also contain the authenticated dashboard route. The clinic reviews both static text and variables before registering each definition. For example, a synthetic summary definition with the single parameter `dashboardUrl` could use `{"body":"A consultation summary is available. Sign in at {{1}}.","parameters":["dashboardUrl"]}`. Submit and verify the actual text in the clinic’s Vobiz tenant.

### Consent, verification, and delivery

The patient saves a number in E.164 format and explicitly opts in. The destination remains pending until the patient sends a short-lived, single-use verification code from the saved WhatsApp number to the clinic account. A valid inbound webhook must match both the challenge and number. The application does not send an unsolicited SMS or WhatsApp verification message. Changing a number starts verification again. Patients can withdraw consent and delete the saved destination from their dashboard or by sending `STOP` from the verified number. Messages already accepted by the provider may still be delivered.

Migration `003-whatsapp-notifications.sql` adds contact preferences and consent history, the event outbox, delivery attempts and histories, webhook deduplication, and quick-reply correlations. Database triggers append events in the existing booking transactions and consume new Phase 5 `clinical_outbox` approval events without copying clinical content. Earlier notifications are not backfilled. The worker claims committed events in a short transaction and contacts Vobiz after the transaction finishes. Each event has a durable idempotency key. A definitive HTTP 429 can retry with bounded backoff and respects `Retry-After`. Timeouts, HTTP 5xx, and interrupted sends have an unknown outcome and are not replayed automatically. The dashboard displays Vobiz acceptance separately from sent, delivered, read, and failed receipts. Callbacks for unresolved Meta message IDs are retained for correlation. An accepted send without a Meta message ID can remain accepted until it can be correlated.

A quick reply must match a server-generated button payload, the quoted outbound Meta message ID, the current verified destination, and an active appointment. Confirm only records an attendance reply. Reschedule and cancel replies record a request and offer the authenticated appointment details where the patient can complete the action. Signed messages from unverified senders and unknown reply payloads cause no booking change. The internal `enqueueReminder({ kind, bookingId, dueAt, idempotencyKey })` supports `reminder`, `join`, and `followup`. Rescheduling and cancellation invalidate obsolete queued reminders. No SIP calls or scheduling engine are part of this phase.

| Route | Access |
|---|---|
| `GET /api/patients/me/whatsapp` | Patient preference and delivery history |
| `POST /api/patients/me/whatsapp` | Patient opt-in, number change, or withdrawal |
| `POST /api/patients/me/whatsapp/verification` | Patient starts ownership verification |
| `GET /api/admin/whatsapp/templates` | Administrator looks up template status |
| `POST /api/admin/whatsapp/templates/sync` | Administrator refreshes status from Meta through Vobiz |
| `POST /webhooks/whatsapp` | Signed Vobiz callback |

Direct numbers are encrypted in SQLite. The worker expires abandoned pending destinations after 30 days and cleans delivery, consent history, and webhook deduplication metadata according to `CITYHEALTH_WHATSAPP_RETENTION_DAYS` (default 90). Run a single worker per SQLite deployment and keep HTTPS, restrictive database permissions, secret storage, and backup retention aligned with clinic policy. Review the provider’s handling of recipients and appointment metadata before using real patient accounts. Deleting local records cannot remove messages and delivery records already held by the provider or recipient.

### Dry run and live smoke test

- Run `npm test` for synthetic accounts, signed webhook payloads, and mocked Vobiz. In dry-run mode the worker records simulated attempts without calling Vobiz, including template status services. Run `node scripts/phase6-browser.js` with Playwright Core via `CITYHEALTH_PLAYWRIGHT` and installed Chromium via `CITYHEALTH_CHROME` to verify the preference screen.
- To validate a clinic tenant, configure HTTPS, verified channel credentials, the signing secret, and an approved Utility template with matching local definitions. Synchronize templates, verify a synthetic patient’s number that your team owns, then create one synthetic appointment with live mode explicitly enabled. Check Vobiz acceptance, callback delivery, and status history. If the template has buttons, check that the reply points to the authenticated dashboard and a booking change still requires action there. Withdraw consent and confirm a later synthetic appointment produces no send.
- If nothing sends, check the patient’s verification state, notification expiry, current booking, approved template name and language, WABA and channel match, and current template review status. For accepted notifications without receipts, check webhook subscription, signing secret, Meta phone-number ID, and whether Vobiz returned the Meta message ID. Leave uncertain sends for provider reconciliation to avoid duplicate delivery.
