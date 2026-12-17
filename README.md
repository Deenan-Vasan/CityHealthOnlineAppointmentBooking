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

The [Phase 9 verification report](PHASE9-VERIFICATION.md) records the results, release blockers, and acceptance instructions for an isolated synthetic database.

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

Administrators provision users via `POST /api/admin/accounts` and enable or disable accounts via `POST /api/admin/accounts/:id/active`. Doctor provisioning requires a specialty ID from `GET /api/specialties`. Verified patient self-registration uses the mobile workflow below. Passwords are stored as scrypt hashes. Users can change their own password through `POST /api/auth/password` after verifying their current password. Account disabling and password changes revoke sessions. Local operator commands and account APIs use the same database.

A patient can update their display name and view their own MRN through the authenticated profile API. An MRN is generated once and belongs to the persistent patient identity. It never appears in bookings, public URLs, audit events, or messaging templates. Administrators manage accounts and schedules without clinical record access.

### Patient accounts, mobile verification and notification consent

**Create account** opens patient registration from the homepage or sign-in dialog. Enter a name, international mobile number, and matching passwords of at least 16 characters. The default country code is +91. Gender and the two notification preferences are optional. A date of birth is unnecessary for the current patient record. Acknowledging the demo terms and privacy notice is required. Account activation, the patient record, and the internal MRN commit together after mobile verification.

Sign in with the verified mobile number including its country code, or with an existing username. Legacy patient, doctor, and administrator credentials remain valid. Enter the current password in the patient dashboard to link or change the account mobile. The old destination remains in place until the new number is verified. Successful verification of a change withdraws consent for the previous destination and revokes existing sessions. **Forgot password?** starts a code challenge sent to the verified account mobile and revokes all sessions after a successful reset. Registration, linking, and recovery do not collect email.

| API | Purpose |
|---|---|
| `GET /api/auth/mobile` | Mobile verification availability and current acknowledgement and consent versions |
| `POST /api/auth/register/start`, `POST /api/auth/register/verify` | Start a patient registration and verify ownership before activating the account |
| `POST /api/auth/recovery/start`, `POST /api/auth/recovery/verify` | Begin recovery and set the new password after verifying the challenge |
| `GET /api/patients/me/contact` | Patient-only profile with masked mobile, independent consent, channel status and available history |
| `POST /api/patients/me/contact/start`, `POST /api/patients/me/contact/verify` | Reauthenticate and prove ownership of a new account mobile |
| `POST /api/patients/me/contact/consent` | Grant or withdraw the specified channel's consent |
| `GET /api/patients/me/notification-readiness` | Patient-only booking readiness flags without identity or contact details |

Requests that begin verification return an opaque challenge ID and expiration. The recipient's code is entered in the website, never in HealthBook AI. Challenges are purpose-bound, expire after ten minutes, accept at most five guesses, and enforce a one-minute resend delay and per-destination rate limits. Contact changes also bind to the authenticated session and account version. Codes are generated randomly and stored as keyed digests. The existing request origin checks, login throttling and server-side session controls apply.

Migration `008-verified-mobile.sql` adds the encrypted account destination and unique keyed lookup to the existing WhatsApp contact row. The account mobile survives notification withdrawal. Channel-specific verification and consent remain in the existing WhatsApp and voice structures. Consent audit records include the applicable version, timestamp and keyed destination. WhatsApp STOP continues to withdraw WhatsApp consent, and WhatsApp delivery still requires its separate Phase 6 verification. Outbound voice uses the verified account mobile when present and retains the existing legacy verified-contact workflow. Each channel's consent can be withdrawn independently. The existing dashboard time zone selector applies to notification history and appointments. Appointment booking works with both preferences off.

#### Verification provider and local testing

Account-mobile verification defaults to off. No production account verification or recovery transport is configured. The Phase 6 inbound WhatsApp challenge authorizes that notification channel and is unsuitable as a public password recovery service. A production rollout needs a separately provisioned SMS verification service or WhatsApp authentication-template service and an implemented transport. Twilio Verify documents SMS and WhatsApp verification. Vobiz documents WhatsApp authentication templates as a separate capability from its SIP trunk. The current CityHealth Vobiz adapter uses appointment Utility templates. A WhatsApp rollout needs an approved authentication template and authorization to use the clinic's business sender. [Twilio Verify API](https://www.twilio.com/docs/verify/api) · [Twilio WhatsApp verification setup](https://www.twilio.com/docs/verify/whatsapp) · [Vobiz WhatsApp authentication templates](https://staging.vobiz.ai/products/whatsapp-overview/)

For a local synthetic run, create an owner-only test directory containing a separate `synthetic-mobile.sqlite` file and a `codes` directory with mode `0700`. Use an isolated copy of the synthetic database or start with an empty file. Set `CITYHEALTH_DATABASE_PATH` to the snapshot, `CITYHEALTH_MOBILE_VERIFICATION=synthetic`, and `CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX` to the absolute codes directory. Provide a separate 32-byte hex value for `CITYHEALTH_WHATSAPP_DATA_KEY` in the test process. Use loopback origins and a test port. If a snapshot already contains encrypted contact data, keep that snapshot's key or use an empty test database. Keep WhatsApp delivery, outbound calling, scribe and reminder scheduling disabled.

Use numbers in the reserved test range `+12025550100` through `+12025550199` for tests that need no external delivery. The fixture writes the randomly generated code in an owner-only file named by the opaque challenge ID. Copy the opaque `challengeId` from the verification start response in your browser's Network panel and run `npm run otp:mock -- <challengeId>` in a second shell with the same test settings. Enter the code on the verification screen. The command prints the active code locally, and verification consumes it. The application never returns or logs the code. Delete the temporary snapshot and outbox after testing. Production and non-loopback configurations reject synthetic mode, and synthetic verified destinations cannot receive live notifications.

### Synthetic demo and Phase 1 migration

Use a local development database. The seed creates `synthetic-patient`, the original `synthetic-doctor-general` test login, and two numbered synthetic doctor accounts for each specialty. It adds 30-minute UTC slots within the next 28 days, including a near-term consultation slot. Existing users, passwords, appointment history, and reserved slots are preserved. On a new database, supply separate passwords for the patient and original general doctor.

```sh
read -rs cityhealth_demo_patient_password
read -rs cityhealth_demo_doctor_password
printf '%s\n%s\n' "$cityhealth_demo_patient_password" "$cityhealth_demo_doctor_password" | npm run db -- seed
unset cityhealth_demo_patient_password cityhealth_demo_doctor_password
```

Numbered doctor usernames follow `synthetic-doctor-<specialty-id>-1` and `synthetic-doctor-<specialty-id>-2`. New passwords are individually generated and saved to the macOS/Linux owner-only `credentials-cityhealth-doctors.json` file printed by the seed command. The file is next to the database in a private directory and is ignored by Git. Use it locally to sign in as a doctor, then retain the passwords in your password manager. Existing doctor passwords are preserved and cannot be recovered by rerunning the seed.

To refresh an existing isolated acceptance database, run the same seed command against its explicit `CITYHEALTH_DATABASE_PATH`. Once the original patient and general doctor exist, the refresh needs no password input:

```sh
npm run db -- seed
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
| `CITYHEALTH_AGENT_START_TIMEOUT_MS` | Overall Engine v2 startup deadline in milliseconds. Defaults to 60000. Accepts 1000 to 180000. |
| `CITYHEALTH_RTC_LOG_LEVEL` | Browser Agora SDK console logging for voice and consultations. Local defaults to INFO (`1`). Set `0` for DEBUG. Production uses ERROR (`3`) or OFF (`4`). The public runtime config exposes only the selected number. SDK log uploads are disabled. |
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
2. Configure `VOBIZ_AUTH_ID` and `VOBIZ_AUTH_TOKEN` on the backend. CityHealth sends them in `X-Auth-ID` and `X-Auth-Token`. The messaging adapter uses `https://api.vobiz.ai/api/v1/Account/{auth_id}/WhatsApp`, with `POST /Message/` for approved template messages, `GET /Channel/{channelId}/Template/` for the registry, and `POST /Channel/{channelId}/Template/Sync/` for the administrator's explicit synchronization action. [Vobiz messaging integration reference](https://github.com/vobiz-ai/Agent-Skills/blob/main/skills/vobiz-whatsapp/SKILL.md) · [Vobiz send payload](https://www.vobiz.ai/docs/whatsapp/api/send-message) · [Vobiz template status fields](https://www.vobiz.ai/docs/whatsapp/api/templates)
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

Available variables are `bookingId` (reference only), `doctorName`, `appointmentDate`, `appointmentTime`, `consultationType` (fixed to online consultation), and `dashboardUrl`. Reviewed templates can also use patient display name, previous appointment date and time for a reschedule, and the linked previous consultation date for a follow-up. CityHealth omits MRNs, medical details, raw clinical notes, and session or RTC credentials. The approved-summary template can carry a patient display name, Booking ID, doctor, consultation date, patient-facing consultation reference and authenticated dashboard link. It requires a current doctor-approved summary. Approved buttons may use `confirm`, `reschedule`, `cancel` as quick-reply actions or `dashboard` as a static HTTPS button pointing to `/dashboard`. Interactive templates must also contain the authenticated dashboard route. The clinic reviews both static text and variables before registering each definition. For example, a synthetic summary definition with the single parameter `dashboardUrl` could use `{"body":"A consultation summary is available. Sign in at {{1}}.","parameters":["dashboardUrl"]}`. Submit and verify the actual text in the clinic’s Vobiz tenant.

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

## Phase 7 — Outbound AI appointment reminders

Outbound calling is disabled by default. It has a separate consent choice and a separate agent from HealthBook. CityHealth reuses a verified phone destination from Phase 6, including the verification generation, and requires a new voice opt-in when that destination changes. It does not infer voice consent from WhatsApp. When someone answers, the agent introduces itself as automated and asks the patient to confirm the active call in their signed-in dashboard. CityHealth only releases the appointment date, time, timezone, and doctor to the agent after account confirmation. No password, one-time code, MRN, clinical information, or spoken proof of identity is requested.

The [controlled PSTN acceptance checklist](docs/pstn-acceptance.md) describes the isolated port 3002 exception and the two separate live test windows. The exception binds a fresh synthetic booking, current voice consent, a single exact allowlisted handset and a matching trusted bridge callback. Production rejects the demo window setting.

### Architecture and provisioning

CityHealth uses **Agora PSTN Gateway + Conversational AI Engine v2**, with Vobiz as the outbound SIP termination provider. The Agora quickstart’s restricted RTC peer configuration and the gateway sample’s channel-bound participants are reflected in the reminder adapter. The Engine REST paths are `/api/conversational-ai-agent/v2/projects/{appId}/join` and `/agents/{id}` with `/leave` for stop. CityHealth verifies the Engine agent is running, then sends the separate gateway `POST https://sipcm.agora.io/v1/api/pstn` request using `action: outbound`. The PSTN leg uses a different UID and RTC token from the agent. The gateway sends an outbound SIP INVITE to the configured Vobiz trunk, then bridges the connected call to the RTC channel. The gateway’s `action: endcall` and Engine `leave` handle teardown. [Agora PSTN Gateway instructions and sample](https://github.com/AgoraIO-Solutions/pstn-doc) · [Agora Next.js quickstart](https://github.com/AgoraIO-Conversational-AI/agent-quickstart-nextjs) · [Agora Engine v2 REST reference](https://docs.agora.io/en/api-reference/api-ref/conversational-ai?versionFallback=1)

Agora’s **Conversational AI Platform Preview** imports a carrier number and uses a native `transport.type=telephony` session with the imported number ID. It has a separate API, provisioning, and region coverage. CityHealth’s Engine v2 App ID and Phase 6 WhatsApp registration do not imply Platform or PSTN entitlement. Phase 7 uses the PSTN Gateway API only. [Agora Platform overview](https://docs.agora.io/en/ai/platform) · [Platform SIP number provisioning](https://docs.agora.io/en/ai/platform/build/phone-calls/import-phone-numbers)

1. Ask Agora to provision the project’s App ID for its PSTN Gateway and Engine v2 custom tools. Configure the App Certificate, Engine REST customer credentials, and the gateway Authorization header granted for that App ID. Engine and gateway authentication are separate.
2. In Vobiz, provision a trunk with **outbound termination**, attach an authorized caller ID, configure credential authentication and any required carrier egress allowlist, and verify the intended destination countries and caller ID routing. Use that trunk’s SIP hostname, port and transport. TLS with SRTP is supported by the adapter when the carrier route supports it. An inbound origination URI routes calls in the opposite direction and is unnecessary for this workflow. Disable carrier recording and transcription. [Vobiz SIP trunk documentation](https://www.vobiz.ai/products/sip-trunking/)
3. Provide a deployment-owned HTTPS gateway relay on an origin separate from the public app. The Agora gateway documentation specifies JSON lifecycle messages without a signature header. The relay must authenticate the provider source using ingress controls confirmed with Agora for your tenant and region, strip incoming authorization headers, and append `Authorization: Bearer <GATEWAY_RELAY_SECRET>` before forwarding to `/webhooks/outbound-voice/gateway`. Do not configure a relay that accepts arbitrary Internet requests. CityHealth also matches the account, destination, dial direction, caller ID, RTC channel or known call ID, UID when present, and event timestamp. A provider with an unverified event ingress is a live deployment blocker. [Gateway event format and delivery semantics](https://github.com/AgoraIO-Solutions/pstn-doc#webhook-events)
4. Configure the public HTTPS CityHealth origin for the Engine custom tools. The agent gets a per-attempt bearer credential via an HTTPS tool header. The tool parameters contain a call correlation reference and structured outcome only. CityHealth keeps credentials in server configuration and runs Engine retention opt-out. Configure OpenAI and Murf data handling separately as appropriate. [Agora Engine custom tools](https://docs.agora.io/en/ai/build/tools/custom-tools) · [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)

| Setting | Purpose |
|---|---|
| `CITYHEALTH_OUTBOUND_VOICE_ENABLED`, `CITYHEALTH_OUTBOUND_VOICE_DRY_RUN`, `CITYHEALTH_OUTBOUND_VOICE_LIVE_AUTHORIZED` | Explicit enablement, dry-run mode, and operator confirmation that the live provider and legal prerequisites are satisfied |
| `CITYHEALTH_OUTBOUND_VOICE_EMERGENCY_STOP` | Suppress queued calls and request shutdown of known live resources. Keep provider credentials available for cleanup |
| `CITYHEALTH_OUTBOUND_VOICE_CONTROL_SECRET`, `CITYHEALTH_OUTBOUND_VOICE_GATEWAY_RELAY_SECRET` | Distinct backend secrets of at least 32 characters for tool/manual validation and the trusted relay |
| `AGORA_PSTN_ENDPOINT`, `AGORA_PSTN_AUTHORIZATION`, `AGORA_PSTN_REGION` | Agora PSTN endpoint, provider-issued Basic header, and documented gateway region |
| `VOBIZ_SIP_HOST`, `VOBIZ_SIP_PORT`, `VOBIZ_SIP_TRANSPORT`, `VOBIZ_SIP_USERNAME`, `VOBIZ_SIP_PASSWORD`, `VOBIZ_SIP_CALLER_ID` | Trunk connection and authorized E.164 caller ID |
| `AGORA_APP_ID`, `AGORA_APP_CERTIFICATE`, `AGORA_OUTBOUND_CUSTOMER_ID`, `AGORA_OUTBOUND_CUSTOMER_SECRET` | Agora conference and Engine v2 credentials. The outbound customer credentials may use the existing Agora REST customer credentials |
| `OPENAI_API_KEY`, `MURF_API_KEY`, `MURF_VOICE_ID`, `CITYHEALTH_OUTBOUND_VOICE_LANGUAGES` | GPT-4o, Murf voice, and optional JSON map from language tags to supported Murf voices |
| `CITYHEALTH_OUTBOUND_VOICE_COUNTRY_PREFIXES`, `CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS` | Allowed country calling prefixes for live dial and exact E.164 test destinations |
| `CITYHEALTH_OUTBOUND_VOICE_START_HOUR`, `CITYHEALTH_OUTBOUND_VOICE_END_HOUR`, `CITYHEALTH_OUTBOUND_VOICE_TIME_ZONE` | Local calling window, default 09:00 to 19:00 in Asia/Kolkata |
| `CITYHEALTH_OUTBOUND_VOICE_CONCURRENCY`, `CITYHEALTH_OUTBOUND_VOICE_CPS`, `CITYHEALTH_OUTBOUND_VOICE_MAX_ATTEMPTS`, `CITYHEALTH_OUTBOUND_VOICE_PATIENT_ATTEMPTS_PER_DAY` | Concurrency, start-rate caps, retries per reminder, and per-patient attempts per rolling 24 hours. Set these within the carrier and Agora entitlements |

### Call states and data

Migration `004-outbound-reminder-calls.sql` stores voice consent, verified destination references, durable requests, attempts, provider IDs, call states, tool deduplication, attendance, and audit metadata. The application does not store raw call audio, transcripts, PSTN callback bodies, or agent tool payloads. Authenticated users see masked numbers. Keep SQLite and backups restricted, and establish retention for consent, status and audit metadata before using real patient data.

The worker deduplicates an appointment’s requests and checks consent, booking revision, local time, destination, and budgets before dialing. The gateway’s initiated, ringing, answered, bridge and hangup events are tracked independently of the Engine lifecycle. Gateway hangup causes map to busy, no answer or declined where reported. The AI records voicemail and wrong-recipient reports through the authorized tool. A patient’s verified attendance response writes a dedicated attendance record. Reschedule or cancellation responses are requests only. The signed-in dashboard still controls booking changes.

Authenticated callbacks can refine missed or out-of-order events. The worker attempts to stop both resources on completion, opt-out, cancellation, or expiry. After restart it reconciles known identifiers and searches the Engine by its unique channel for an agent whose start response was lost. An ambiguous PSTN initiation is never retried automatically. Until a callback gives a call ID, PSTN cleanup relies on the gateway’s configured deadline. Late callbacks can still trigger cleanup. A definite busy or no-answer for a scheduled reminder can retry within the frequency limits. Manual test calls run once per booking slot and mode. Run one worker per SQLite database with synchronized clocks and keep provider credentials available until cleanup completes.

Applications must comply with applicable automated-call disclosures, verified caller ID, consent, do-not-call, registration, local time, frequency, and provider restrictions. CityHealth does not query external suppression or carrier compliance systems. Have the clinic and carrier review the eligible service class, permitted jurisdictions, destination-local calling window, and any registrations before enabling live calls. [FCC AI-generated voice ruling](https://docs.fcc.gov/public/attachments/FCC-24-17A1.pdf) · [TRAI sender registration and consent guidance](https://trai.gov.in/advice-to-senders)

| Endpoint | Purpose |
|---|---|
| `GET /api/patients/me/voice-reminders`, `POST /api/patients/me/voice-reminders` | View history and preferences, opt in, or withdraw |
| `POST /api/patients/me/voice-reminders/{callId}/verify` | Assigned patient confirms their own active call |
| `GET /api/admin/voice-reminders/preview/{bookingId}`, `POST /api/admin/voice-reminders` | Administrator reviews and deliberately confirms a restricted test |
| `GET /api/admin/voice-reminders/{callId}` | Administrator checks the test result |
| `POST /webhooks/outbound-voice/gateway` | Authenticated gateway relay |
| `POST /webhooks/outbound-voice/details`, `POST /webhooks/outbound-voice/outcome` | Scoped Engine tools for protected details and structured outcomes |

The worker exposes `enqueueReminder({ bookingId, dueAt, idempotencyKey })`, `eligible(bookingId)`, and `tick()` for future internal callers. Appointment transitions invalidate obsolete events transactionally. No recurring scheduler or inbound call service is installed.

### Verification and troubleshooting

- Run `npm test` for mocked PSTN, Engine and tool HTTP flows. Run `node scripts/phase7-browser.js` with `CITYHEALTH_PLAYWRIGHT` pointing to Playwright Core and `CITYHEALTH_CHROME` to an installed Chromium executable. The browser test uses a synthetic verified account and checks the operator confirmation in dry-run mode.
- For a live smoke test, use a consented and verified test number under your control. Verify the configured region, Vobiz outbound termination and caller ID, provider permissions, and authenticated relay with your operators. In `/admin/voice-reminders`, sign in as administrator, review the appointment and destination, and deliberately confirm the live test. Verify PSTN ringing, the automated greeting, both directions of audio, signed-in call confirmation, accurate appointment information, structured outcome, hangup, and both resource stops. Use only synthetic appointment information.
- If the agent starts but no phone rings, inspect the provisioned outbound gateway, CIDR rules, carrier credentials, caller ID and destination permissions. If the phone rings but details remain unavailable, check the relay’s bridge event and the patient’s signed-in confirmation. If a trigger times out, inspect provider and carrier state before attempting a new call. Never bypass the unknown or duplicate-call restrictions.

## Phase 8 — Appointment reminder scheduler

The scheduler is off by default. It plans and enqueues timed reminders in SQLite. The existing WhatsApp outbox and outbound SIP worker perform delivery. Booking, cancellation, and reschedule confirmations still use the Phase 6 transaction triggers. The Phase 5 approval event still produces the Phase 6 generic summary alert after doctor approval. The scheduler does not produce those immediate events.

### Default timeline

| When | Message or call |
|---|---|
| After booking commits | Existing WhatsApp confirmation |
| 1 minute after booking commits | AI voice confirmation call |
| After a reschedule or cancellation commits | Existing WhatsApp update |
| 24 hours before a confirmed follow-up | WhatsApp follow-up reminder |
| 30 minutes before | AI voice reminder if permitted and attendance has not been confirmed |
| 15 minutes before | WhatsApp consultation join reminder |
| After the attending doctor approves | Existing WhatsApp summary-availability alert with authenticated dashboard access |

Offsets are elapsed durations against the UTC booking commit or appointment time. The regular 24-hour WhatsApp appointment reminder is disabled by default. Its approved template and delivery history are retained. A confirmation call applies to the original booking and expires at the earlier of five minutes after its due time or five minutes before the appointment. Advance reminders skip missed thresholds. A join reminder can be queued immediately if more than five minutes remain. Voice reminders expire at the earlier of 30 minutes after their due time or the join threshold. Join reminders expire five minutes before the start. Recovery only dispatches jobs inside these windows.

Voice quiet hours use the patient’s saved IANA time zone and the Phase 7 permitted hours. The clinic’s configured zone is the default until the patient chooses one. A voice job can wait until the next permitted local time within its delivery window. Destination restrictions, the verified phone generation, separate voice consent, rate and concurrency budgets, and the Phase 7 emergency stop still apply. Voicemail and busy or no-answer handling remain with the voice worker. A provider timeout or unknown initiation outcome does not cause another dial.

### Lifecycle and authorization

Migration `005-unified-reminders.sql` adds appointment revisions, durable jobs and leases, delivery-status snapshots, patient calling time zones, attendance, scheduler controls, and a follow-up relationship. The booking transaction records a revision for each new booking or reschedule. Cancellation and terminal appointment changes invalidate future jobs transactionally. Rescheduling retains its Booking ID and creates a new revision with the updated clinician and slot. Both provider workers recheck the current revision and eligibility before sending. An external request already accepted by a provider may still complete. The voice worker requests cleanup of an obsolete active call.

The signed-in patient can confirm attendance for their current appointment. The scheduler also recognizes the existing validated WhatsApp attendance quick reply and an authenticated reminder call outcome. Each attendance confirmation applies to that revision and suppresses the scheduled reminder call. Acknowledging a new booking during the confirmation call does not record attendance. Both voice calls require the updated independent voice consent, and disclose appointment details only after the patient verifies the active call in the signed-in dashboard. Existing reminder-only consent records remain in the audit history.

A follow-up is a new confirmed booking linked to a completed appointment owned by the same patient. Use **Book follow-up** on the completed appointment and go through the usual slot review and confirmation. A completed origin can have one upcoming follow-up at a time. The scribe and draft text cannot create bookings. Reminder templates contain no MRN, clinical text, or account credentials.

### Worker and configuration

| Setting | Default |
|---|---|
| `CITYHEALTH_REMINDERS_ENABLED` | `false` |
| `CITYHEALTH_REMINDERS_DRY_RUN` | `true` |
| `CITYHEALTH_REMINDER_WHATSAPP_ENABLED` | `false` |
| `CITYHEALTH_REMINDER_WHATSAPP_HOURS_BEFORE` | `24` |
| `CITYHEALTH_REMINDER_VOICE_MINUTES_BEFORE` | `30` |
| `CITYHEALTH_REMINDER_JOIN_MINUTES_BEFORE` | `15` |
| `CITYHEALTH_REMINDER_FOLLOWUP_HOURS_BEFORE` | `24` |
| `CITYHEALTH_REMINDER_WORKER_INTERVAL_MS` | `10000` |
| `CITYHEALTH_REMINDER_MAX_ATTEMPTS` | `3` coordinator attempts |
| `CITYHEALTH_REMINDER_BATCH_SIZE` | `10` jobs per cycle, processed sequentially |

The enabled advance WhatsApp offsets must exceed the voice reminder offset, which must exceed the join offset. Changing offsets applies when a revision is first planned. Migration 010 moves unattempted reminders using the old two-hour default to 30 minutes and retains attempted calls for audit. The former hours-based voice setting is retired. Run the existing `npm start` process and configure the individual Phase 6 and Phase 7 switches explicitly. The scheduler cannot turn on a disabled provider. Scheduler dry run evaluates eligibility and records a simulated result without inserting a provider event. It consumes the due simulation, so it does not become a live send when the mode changes. Individual provider dry-run controls still apply when the scheduler is live.

The SQLite design runs one active scheduler per database with a renewable two-minute owner and job lease. An idempotency key is scoped to the appointment revision, reminder kind, channel, and offset. The same SQLite transaction writes the provider queue row and finalizes the claimed scheduler job. A crash before commit leaves the lease recoverable. Failures back off and stop at their attempt or deadline limit. Provider sends and reconciliation happen outside those transactions. Provider status is copied into the reminder history, and a queued row does not imply delivery. A multi-instance PostgreSQL deployment would need database-clock leases, row locking such as `FOR UPDATE SKIP LOCKED`, fencing on finalization, and equivalent unique keys and transaction boundaries for the channel queues.

### Dashboard and endpoints

Patients see the schedule, confirmed attendance, and follow-up bookings on their dashboard alongside the existing WhatsApp and AI call preferences and histories. Administrators can open `/admin/reminders` to review policy, counts, and worker heartbeat, pause or resume an enabled deployment, preview a dry run, or reconcile eligible due jobs. These controls provide no arbitrary recipient, dialing, or messaging capability.

| Endpoint | Purpose |
|---|---|
| `POST /api/appointments` with optional `followUpFor` | Confirm a slot against an owned completed appointment |
| `GET /api/patients/me/reminders` | Authorized patient schedule, attendance, and provider status |
| `POST /api/patients/me/reminders/time-zone` | Set the patient’s quiet-hours zone |
| `POST /api/appointments/{bookingId}/attendance` | Confirm attendance as the booking’s patient |
| `GET /api/admin/reminders` | Administrator policy, counts, and health |
| `POST /api/admin/reminders/pause`, `/preview`, `/reconcile` | Pause or resume, preview without delivery, or process eligible jobs |

### Verification and deployment

Run `npm test` and `npm audit`. Run `node scripts/phase8-browser.js` with `CITYHEALTH_PLAYWRIGHT` set to Playwright Core and `CITYHEALTH_CHROME` to a Chromium executable. The tests use synthetic appointments and mocked providers. The scheduler is intended to run with the application and both channel workers using the same SQLite database. Before enabling production delivery, validate the Phase 6 approved Utility templates and Phase 7 provisioned relay, calling configuration, and jurisdiction-specific controls. Review health and suppressed counts and keep delivery credentials on the server. Automated tests place no PSTN calls and send no live WhatsApp messages.

## HealthBook AI booking and notification results

The booking review reads the authenticated patient's current notification readiness. The readiness response exposes verification, channel consent, provider configuration, dry-run and scheduler flags. The review can link to **Notification preferences** without pausing booking. Contact details and verification codes stay in the account flow.

The patient can say **Confirm this appointment** after HealthBook reads the current proposal, or use the accessible confirmation button. The server checks the proposal, patient, availability version and slot before committing. The same appointment history trigger creates the WhatsApp confirmation outbox row for voice and manual reservations. The scheduler uses the existing appointment revision and plans jobs against the configured offsets. Confirmation retries and lost-response reconciliation read the persisted Booking ID and notification state. Notification planning, template checks and delivery can fail independently of the committed reservation.

After the commit, the backend uses Agora Engine v2's speak endpoint to read the actual appointment, patient-local time and Booking ID. The announcement uses the committed outbox state and eligible reminder jobs. It distinguishes simulation from actual delivery and conditions calling on attendance and delivery rules. Step 5 shows the appointment and current notification states, with links to the appointment and dashboard. The browser briefly refreshes delivery status and allows the patient to finish the voice session. [Agora Voice Agent REST API](https://docs.agora.io/en/api-reference/api-ref/conversational-ai?versionFallback=1)

| Status | Meaning |
|---|---|
| Queued or submitting | The local outbox is waiting or a send is in progress. |
| Provider accepted | Vobiz accepted the request. The recipient's delivery still awaits a receipt. |
| Sent, delivered or read | A verified provider update reported the corresponding state. |
| Awaiting template verification or approved template unavailable | The verified destination is eligible and the worker still needs a matching approved Utility template. |
| Scheduled | The active appointment revision has an eligible reminder job and an open delivery window. Attendance confirmation can suppress a planned call. |
| Dry-run | The applicable scheduler or provider worker simulates the notification without sending a message or dialing. |
| Disabled, not enabled or verification required | The deployment or scheduler is disabled, consent is off, or the destination still requires verification. |
| Failed, skipped, expired or delivery unverified | The delivery failed definitively, was suppressed, missed its window, or has an unknown provider outcome. |

The default timeline includes immediate WhatsApp confirmation, an AI confirmation call one minute after booking, an AI reminder call 30 minutes before if attendance remains unconfirmed, and a WhatsApp join reminder 15 minutes before. A doctor-approved summary can create a generic availability message. Short-notice bookings skip missed thresholds and may still qualify for a join reminder. The durable scheduler and provider workers check consent, verification, deadlines, patient-local voice quiet hours, attendance, pause and emergency stop. Rescheduling and cancellation invalidate jobs for the obsolete revision.

Use an isolated synthetic snapshot and the tests in `test/voice-booking-notifications.test.js` for the delivery and scheduler scenarios. An operator dry run uses the existing per-provider and scheduler dry-run flags with the applicable workers enabled for the isolated environment. In controlled demo mode, live WhatsApp confirmation is available only through the exact-message release workflow for explicitly authorized development recipients. The separate mock OTP mode retains its verification gates. Outside mock mode, mock-verified identities cannot authorize live delivery. Verify the outbox state and absence of outbound network calls with mocks. Keep the live HealthBook booking test on Agora Web RTC with notification delivery disabled.

Live WhatsApp delivery requires an approved `cityhealth_appointment_confirmation` Utility template in the configured WABA and language, with matching text, parameters and buttons. The reviewed appointment fields are patient name, Booking ID, doctor name, local date, local time with zone and consultation type. Patient display names are used only when the approved definition includes them. Existing reviewed dashboard links remain supported. Live AI reminder calls require an authorized Agora PSTN Gateway project, Vobiz SIP termination and caller ID, signed callback relay, allowed destinations and verified consent. Production account verification still requires separately provisioned SMS or WhatsApp authentication-template delivery. Provider activation requires an authorized acceptance run. [Vobiz WhatsApp template reference](https://www.vobiz.ai/docs/whatsapp/api/templates) · [Agora SIP trunk setup](https://docs.agora.io/en/ai/studio/deploy/sip-trunk)

### Vobiz account credentials and template audit

Use a main account Auth ID (`MA_`) or a subaccount Auth ID (`SA_`) that has access to the configured WhatsApp channel. Set `VOBIZ_AUTH_ID` and `VOBIZ_AUTH_TOKEN` to the matching credential pair. CityHealth uses that Auth ID in both the account-scoped URL and the `X-Auth-ID` header. A subaccount can read AstroVani if the channel is visible in its account-scoped channel list. For HTTP 401, verify the credential pair. For HTTP 403 or 404, check channel assignment and ask Vobiz to provision access to the existing channel if needed. [Vobiz authentication](https://www.vobiz.ai/docs/whatsapp/api/authentication) · [Vobiz channel API](https://www.vobiz.ai/docs/whatsapp/api/channels)

The read-only `npm run whatsapp:templates` audit shows provider languages, approval statuses and body placeholder counts alongside local compatibility. Language codes are exact. Set each `VOBIZ_TEMPLATE_*_LANGUAGE` to the approved provider code, such as `en` when the registry lists `en`. Complete the reviewed `CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS` manifest before a template can be eligible. The audit does not infer parameter meanings from placeholder positions.

For template review, record the exact body and static components from the provider registry and propose one CityHealth field per numbered placeholder. Compare body links and buttons separately. An approved template can contain a URL placeholder in its body and have an empty button list. Review whether the proposed link opens the authenticated dashboard on the authorized HTTPS origin. Treat a field the payload builder cannot supply, an unapproved disclosure, or a missing public origin as a blocker for the affected template. Keep the draft separate from the runtime manifest until the mappings are approved.

### Controlled delivery from the isolated development instance

Use this procedure only after the holder of each test destination has explicitly authorized the test. Keep the original `.env` and acceptance database intact. Supply settings in the test process environment or an ignored, private test environment file. The application must listen on loopback, and the isolated directory and code outbox must each have mode `0700`.

| Purpose | Exact settings |
|---|---|
| Isolated mock OTP | `NODE_ENV=development`, `HOST=127.0.0.1`, a separate `PORT`, loopback-only `ALLOWED_ORIGINS`, `CITYHEALTH_DATABASE_PATH=/absolute/private-test/synthetic-mobile.sqlite`, `CITYHEALTH_MOBILE_VERIFICATION=synthetic`, `CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX=/absolute/private-test/codes`, and a separate 64-hex-character `CITYHEALTH_WHATSAPP_DATA_KEY`. Leave `SESSION_COOKIE_SECURE=false` for an HTTP loopback origin. |
| Exact recipients | `CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS` takes comma-separated E.164 numbers explicitly authorized for this test. Leave it empty for ordinary synthetic development. The app accepts this setting only in isolated demo or mock OTP mode. Fictional numbers are valid for OTP testing and are excluded from the live allowlist. |
| AstroVani channel | `VOBIZ_WHATSAPP_CHANNEL_ID=61f87c72-cce8-42a3-a255-1698c45ae141`, `VOBIZ_WHATSAPP_WABA_ID=1876686330145792`, and `VOBIZ_WHATSAPP_BUSINESS_PHONE=+15558722055`. Use your actual `VOBIZ_WHATSAPP_PHONE_NUMBER_ID`, `VOBIZ_AUTH_ID`, `VOBIZ_AUTH_TOKEN`, and `VOBIZ_WHATSAPP_WEBHOOK_SECRET`. The Messaging API authenticates with the two X-Auth headers. |
| Approved template definitions | Set `CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS` to the reviewed JSON manifest. For each of the seven `VOBIZ_TEMPLATE_*` entries in `.env.example`, use the corresponding registry language via its `_LANGUAGE` setting. The default is `en_US`. Use the precise body, header, footer, positional fields and button order returned by the approved template. Set `CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN` to the approved HTTPS dashboard origin and optionally set `CITYHEALTH_WHATSAPP_TIME_ZONE` as the notification display fallback. |
| Agora and Vobiz voice | Use the configured `AGORA_APP_ID`, `AGORA_APP_CERTIFICATE`, `AGORA_CUSTOMER_ID`, `AGORA_CUSTOMER_SECRET`, `OPENAI_API_KEY`, `MURF_API_KEY`, and `MURF_VOICE_ID`. The gateway uses `AGORA_PSTN_ENDPOINT=https://sipcm.agora.io/v1/api/pstn`, `AGORA_PSTN_AUTHORIZATION`, and `AGORA_PSTN_REGION`. Set `VOBIZ_SIP_HOST`, `VOBIZ_SIP_PORT`, `VOBIZ_SIP_TRANSPORT`, `VOBIZ_SIP_USERNAME`, `VOBIZ_SIP_PASSWORD`, and `VOBIZ_SIP_CALLER_ID`. `AGORA_OUTBOUND_CUSTOMER_ID` and `AGORA_OUTBOUND_CUSTOMER_SECRET` optionally override the Engine account. |
| Callback authentication | Use `CITYHEALTH_OUTBOUND_VOICE_CONTROL_SECRET` for Engine tools and `CITYHEALTH_OUTBOUND_VOICE_GATEWAY_RELAY_SECRET` for the trusted relay. Set the distinct HTTPS origins using `CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN` and `CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL`. Forward only the signed WhatsApp and authenticated outbound-voice webhook routes to localhost. Keep the mock registration, recovery, and verification endpoints on loopback. |
| Voice destination limits | Set `CITYHEALTH_OUTBOUND_VOICE_COUNTRY_PREFIXES` for the permitted destination countries and `CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS` for the administrator's immediate-call destinations. Each immediate live call must also pass the development allowlist, normal consent checks, and the patient-local calling window. Configure that window with `CITYHEALTH_OUTBOUND_VOICE_START_HOUR`, `CITYHEALTH_OUTBOUND_VOICE_END_HOUR`, and `CITYHEALTH_OUTBOUND_VOICE_TIME_ZONE`. |
| Independent delivery switches | WhatsApp uses `CITYHEALTH_WHATSAPP_ENABLED` and `CITYHEALTH_WHATSAPP_DRY_RUN`. Voice uses `CITYHEALTH_OUTBOUND_VOICE_ENABLED`, `CITYHEALTH_OUTBOUND_VOICE_DRY_RUN`, `CITYHEALTH_OUTBOUND_VOICE_LIVE_AUTHORIZED`, and `CITYHEALTH_OUTBOUND_VOICE_EMERGENCY_STOP`. The scheduler uses `CITYHEALTH_REMINDERS_ENABLED` and `CITYHEALTH_REMINDERS_DRY_RUN`. Keep all delivery switches disabled or in dry run until separately authorized, and keep `CITYHEALTH_SCRIBE_ENABLED=false`. |
| Reminder timeline | `CITYHEALTH_REMINDER_WHATSAPP_ENABLED=false`, `CITYHEALTH_REMINDER_VOICE_MINUTES_BEFORE=30`, `CITYHEALTH_REMINDER_JOIN_MINUTES_BEFORE=15` and `CITYHEALTH_REMINDER_FOLLOWUP_HOURS_BEFORE=24`. |

**Mock account and recovery.** Register with a reserved number, read the OTP with `npm run otp:mock -- <challengeId>`, then sign in. Use **Forgot password?** for recovery or **Add and verify mobile** in the patient profile to link or change a number. Wait for the resend cooldown when repeating a challenge. The dashboard marks account verification as mock. A test destination authorized for live WhatsApp still needs a separate signed WhatsApp verification challenge. The independent AI call consent applies to the exact allowlisted test destination.

**Template audit and held WhatsApp test.** Run `npm run whatsapp:templates` for a read-only registry check covering approval, language, positional fields and button actions. Use the existing AstroVani channel and approved Utility templates. Follow the [held confirmation procedure](#local-https-whatsapp-acceptance) for live confirmation testing. Join and summary require an authorized dashboard HTTPS origin. [Vobiz send API](https://www.vobiz.ai/docs/whatsapp/api/send-message) · [Template registry](https://www.vobiz.ai/docs/whatsapp/api/templates) · [Signed webhooks](https://www.vobiz.ai/docs/whatsapp/webhooks/events)

**Immediate AI reminder call.** Keep the timed scheduler paused. Once the authorized destination has independent call consent, sign in as an administrator and open `/admin/voice-reminders`. Preview the synthetic Booking ID during the allowed calling window, review the masked destination and confirm the test. Start with voice dry run, then set the live voice switches only for a separately authorized test. Answer the call and confirm the active call in the signed-in patient dashboard before the assistant discloses appointment details. Verify the stated local time, attendance recording, and clean hangup. Rescheduling and cancellation requests lead to the authorized dashboard workflow. [Agora PSTN Gateway API](https://github.com/AgoraIO-Solutions/pstn-doc)

Vobiz publishes SMS documentation and describes WhatsApp Authentication templates. The clinic's SMS entitlement and approval of a CityHealth Authentication template must be confirmed before either can replace mock OTP in production. Keep verification transport configuration separate from the Utility reminder templates. [Vobiz SMS API overview](https://www.vobiz.ai/products/sms-rcs/) · [WhatsApp template categories](https://www.vobiz.ai/docs/whatsapp/api/templates)

## AWS EC2 deployment

The [EC2 deployment runbook](deploy/ec2/README.md) contains the Nginx and systemd setup, database backup and migration procedure, and webhook configuration table. Keep production delivery disabled until a genuine mobile ownership verification workflow and appropriate privacy safeguards are in place. Production startup rejects live WhatsApp or call configuration.

## Local HTTPS WhatsApp acceptance

Use a separate synthetic database and expose only `POST /webhooks/whatsapp`. Keep the existing application and database on port 3000 separate from this exercise. Run these commands on your Mac:

```sh
npm run whatsapp:acceptance:init
```

The command prints a private temporary directory. It seeds synthetic appointments and writes a restricted `.env` and `credentials-acceptance.txt`. It leaves the project's original database and credentials alone. In the temporary `.env`, set `CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS` to the exact E.164 number you authorize. Restart the acceptance process whenever you change that file. The defaults use `CITYHEALTH_MOBILE_VERIFICATION=demo`, an owner-only `CITYHEALTH_MOBILE_SYNTHETIC_OUTBOX`, and `CITYHEALTH_DATABASE_PATH` pointing to that directory's `synthetic-mobile.sqlite`. The generated `CITYHEALTH_WHATSAPP_DATA_KEY` protects the disposable database.

The initialized file uses the configured `VOBIZ_AUTH_ID`, `VOBIZ_AUTH_TOKEN`, `VOBIZ_WHATSAPP_CHANNEL_ID`, `VOBIZ_WHATSAPP_WABA_ID`, `VOBIZ_WHATSAPP_PHONE_NUMBER_ID`, `VOBIZ_WHATSAPP_BUSINESS_PHONE`, the seven `VOBIZ_TEMPLATE_*_LANGUAGE` settings and `CITYHEALTH_WHATSAPP_TEMPLATE_DEFINITIONS`. It generates a separate `VOBIZ_WHATSAPP_WEBHOOK_SECRET` for the test subscription. Use `CITYHEALTH_WHATSAPP_ENABLED=true`, `CITYHEALTH_WHATSAPP_DRY_RUN=true` and `CITYHEALTH_DEV_WHATSAPP_HOLD=true` for the whole test. Hold mode disables automatic delivery. It requires isolated mobile testing and keeps `CITYHEALTH_REMINDERS_ENABLED`, `CITYHEALTH_OUTBOUND_VOICE_ENABLED` and `CITYHEALTH_SCRIBE_ENABLED` false. Leave the webhook-only tunnel out of `ALLOWED_ORIGINS` and `CITYHEALTH_WHATSAPP_PUBLIC_ORIGIN`. Join and summary links need a separate authorized dashboard origin with authenticated access.

In separate terminals, start the acceptance app from the generated directory and run the proxy from the checkout. Set `cityhealth_checkout` to the absolute checkout path and `cityhealth_acceptance` to the printed directory.

```sh
cd "$cityhealth_acceptance"
node "$cityhealth_checkout/server.js"
```

```sh
cd "$cityhealth_checkout"
npm run whatsapp:webhook-proxy -- 3001 3002
```

Install ngrok with `brew install ngrok`. Retrieve an agent authtoken from your ngrok account and configure it locally using a hidden prompt. The following commands use zsh.

```zsh
read -rs 'cityhealth_ngrok_token?ngrok agent token: '
ngrok config add-authtoken "$cityhealth_ngrok_token"
unset cityhealth_ngrok_token
ngrok config check
ngrok http http://127.0.0.1:3001 --inspect=false
```

Point ngrok at port 3001. The proxy forwards raw JSON only on the exact callback path, drops cookies and forwarded identity headers, and relay responses contain only the upstream status. The acceptance app is browsed locally at `http://127.0.0.1:3002`. [ngrok macOS installation](https://ngrok.com/download/mac-os) · [ngrok agent authentication](https://ngrok.com/docs/gateway/agent/authtokens)

Reuse the existing AstroVani webhook subscription when it already points to the exact ngrok HTTPS forwarding URL plus `/webhooks/whatsapp`. The callback handles `message.inbound` and `message.status`. Use the generated acceptance `VOBIZ_WHATSAPP_WEBHOOK_SECRET`. Vobiz POSTs JSON and sends `X-Webhook-Signature` as hex HMAC-SHA256 over the unchanged body. CityHealth returns HTTP 200 after durably applying an authenticated event. An unsigned request to the callback should return 401, and every other path should return 404. Keep the provider test subscription separate from existing integrations. [Vobiz webhook security](https://www.vobiz.ai/docs/whatsapp/webhooks) · [Vobiz WhatsApp event reference](https://www.vobiz.ai/docs/whatsapp/webhooks/events)

**Demo account and preferences.** Set `CITYHEALTH_MOBILE_VERIFICATION=demo` in the isolated acceptance environment and keep its existing database and data key. Keep the private `codes` directory for the isolation check. Restart only the acceptance backend. Existing mobile and password logins continue to work. New patients enter a synthetic display name, international mobile number and matching passwords, accept the terms, and go directly to their dashboard. The demo does not issue OTPs or label a registered number as ownership-verified. Unauthenticated password recovery is disabled. Patients can change their password with their current password. Changing a mobile number withdraws both destination-specific preferences and revokes the previous sessions.

1. Sign in to the existing synthetic account and check WhatsApp consent in **Contact and notification preferences**. Each channel has its own opt-in. The operator-authorized E.164 destination must match the account mobile and stored WhatsApp consent. Demo mode disables manual verification and invalidates pending codes. Use only synthetic patient and appointment data. Keep calls, scribe and scheduled reminders disabled.
2. Run the read-only template audit from the acceptance directory using `node "$cityhealth_checkout/scripts/check-whatsapp-templates.js"`. Confirm the appointment confirmation is approved, eligible and configured with language `en`. Join and summary require a separate authorized dashboard origin.
3. Book a future slot by voice and verify the actual Booking ID in both dashboards. From the acceptance directory run `node "$cityhealth_checkout/scripts/whatsapp-held-confirmation.js" preview CH-…`. It reports the masked test destination, exact message, current consent and review fingerprint. Confirm the exact recipient and message with the operator before releasing anything.
4. After explicit approval, run `node "$cityhealth_checkout/scripts/whatsapp-held-confirmation.js" release CH-… <fingerprint>` from the acceptance directory. Release rechecks the committed appointment, current template, exact recipient allowlist and consent. It claims one unattempted confirmation. All other events remain held. Provider acceptance and signed delivery receipts appear as different states. A signed STOP withdraws WhatsApp consent even for an unverified demo destination.

If the provider definitively rejects the first attempt, use `preview-retry CH-…` with the same script. It preserves the original event and attempt, and issues a separate fingerprint only while the booking, template, recipient and consent remain eligible and there is no acceptance or receipt evidence. After reviewing the exact recipient and message and obtaining fresh operator approval, use `release-retry CH-… <retry-fingerprint>` once. An unknown outcome or provider acceptance blocks this retry. Send-failure diagnostics include HTTP status, recognized provider codes, a safe error description and available correlation ID. They omit raw provider bodies and full mobile numbers.

For a separately approved automatic acceptance run, use the isolated loopback demo database on port 3002 with WhatsApp enabled, dry run and hold set to true. Keep PSTN, scheduled reminders and scribe disabled. Verify the signed callback route, approved English Utility templates and current consent for the single exact allowlisted synthetic destination.

Set `CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_FROM` to the agreed UTC start (ISO 8601 with milliseconds) and reload the isolated app. Use a fresh start so older queued events stay held. The window permits freshly committed confirmations, reschedules and cancellations. `CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_MINUTES` defaults to 30 (1–60) and `CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_LIMIT` defaults to 3 (1–10). The limit counts submissions, including failed or uncertain outcomes, across restarts. The worker checks the appointment, recipient, consent and template again before claiming an attempt. It makes no automatic retries in this mode.

Leave the start setting blank between runs. To disable new attempts early, clear the start or set `CITYHEALTH_DEV_WHATSAPP_TRANSACTIONAL_STOP=true` and reload the isolated app. The stop setting also blocks manual releases and a request already submitted may still complete. Authorized operators can use `npm run whatsapp:held-confirmation -- preview-reschedule <Booking-ID>` from an isolated checkout with its acceptance environment loaded. A separate approval of the rendered message and masked destination is required before using `release-reschedule <Booking-ID> <fingerprint>`.

See the [live WhatsApp acceptance checklists](docs/whatsapp-template-acceptance.md) for the seven reviewed templates.

The account-scoped send request keeps Utility classification in the local approval check. Its wire payload omits `template.category` and uses `channel_id` without `waba_id`.
