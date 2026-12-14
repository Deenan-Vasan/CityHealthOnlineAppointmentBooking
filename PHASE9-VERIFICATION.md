# CityHealth AI v2 Phase 9 verification

Phase 9 started on feature/cityhealth-ai-v2 at e43a7e18de4865f186ce3ffff35e4114a92a65fe with a clean checkout matching its upstream. Phase 1–8 commits were present above main at c57bf432593b40ed52ee2bc533beccb863975059. The run used Node 22.22.3, Chrome 159.0.8154.58, Playwright Core 1.66.0, synthetic accounts, and isolated databases. No provider credentials were configured in the checkout.

## Test evidence

The Chrome acceptance runner blocks external requests. The Phase 5–8 Chrome runners are separate workflows. The automation distinguishes RTC SDK simulations and mocked provider responses from live services.

| ID | Feature and procedure | Expected result | Actual result | Status and classification | Evidence or defect |
|---|---|---|---|---|---|
| A01 | Run npm ci, npm test, npm audit, JS checks and independent HTML5 parsing | Locked dependencies install and verification is clear | 82 packages installed. Baseline 102 passed, final 104 passed, zero failed. Audit found zero vulnerabilities. HTML5 parse found zero errors, IDs were unique, and JavaScript compiled | Pass · local | automated-summary.txt |
| A02 | Bootstrap and seed a fresh database via CLI, start the real server, book, stop with SIGTERM, restart | Migrations and role access work. Booking persists and old session fails | Schema version 5, no foreign-key errors, booking persisted and old cookie returned 401 | Pass · local | test/phase9.test.js |
| A03 | Upgrade a synthetic version 4 SQLite database and reopen twice | Migration 005 backfills one active revision with no duplicate | Expected version and revision verified twice | Pass · local | test/phase8.test.js |
| S01 | Request public assets, legacy source, environment, Git and database paths. Test origin, CSRF controls, sessions and login limits | Only allowlisted assets served. Invalid requests denied | Assets loaded, restricted files returned 404, and authentication, expiry, logout and throttle tests passed | Pass · local | test/security.test.js, test/phase9.test.js |
| B01 | Navigate to directory, filter specialty and open availability on desktop 1440×900, tablet 820×1180 and mobile 390×844 | Correct specialty results and no horizontal overflow | All three viewports passed | Pass · Chrome local | home-desktop.png, home-tablet.png, home-mobile.png |
| B02 | Provision patient and doctor via administrator API. Sign in and out as the new patient. Request own MRN and unrelated booking | Only provisioned account can sign in, only own MRN visible. Access ends on logout | Provisioning succeeded, own MRN matched, unrelated booking returned 404 and logged-out session returned 401. The app has no public registration | Pass · Chrome local | browser-summary.txt |
| B03 | Review, confirm, change display zone, reschedule, then cancel a manual booking | Review does not write a booking. Reschedule retains Booking ID. Early join blocked and cancellation enters history | Persisted only after confirmation, displayed GMT−4, retained ID on reschedule and showed cancellation in history | Pass · Chrome local | booking-review.png |
| B04 | Confirm an owned follow-up and inspect patient preferences and reminder panels | Follow-up persists against the completed origin | Linked booking persisted. WhatsApp, voice and reminder panels rendered | Pass · Chrome with mocked providers | patient-dashboard.png |
| B05 | Sign in and out as doctor, view doctor dashboard and request a patient MRN | Assigned dashboard opens, MRN endpoint denied and sign-out revokes session | Dashboard displayed, record returned 403 and signed-out session returned 401 | Pass · Chrome local | doctor-dashboard.png |
| B06 | Sign in as administrator, preview scheduler and request patient record | Preview available without dispatch or clinical access | Preview displayed with zero provider sends/dials and 403 on patient record | Pass · Chrome with mocked providers | administrator-scheduler.png |
| B07 | Submit the sign-in form with JavaScript disabled using a synthetic credential | Native submission uses POST and leaves URL query empty | Browser request was POST with no query. Regression checks POST on all seven forms | Pass · Chrome local | SEC-01, browser-summary.txt |
| I01 | Test scoped grants, device preflight and permission outcomes, audio-only join, peer media, mute/camera, reconnection, renewal, leave, two authorized participant reports and doctor completion | Only assigned peers can use their room and lifecycle or device controls behave as intended | Mocked device, media and server assertions passed, including denied permission and revoked grants | Pass · mocked RTC | test/phase2.test.js, test/phase2-browser.test.js, test/phase4-rtc.test.js, test/rtc-client.test.js |
| I02 | Verify HealthBook v2 request mapping, agent-only data-stream handling, doctor/slot proposal and explicit confirmation | GPT-4o, Murf and Anam mapping preserved. Proposal persists only after confirmation | Mock request and booking assertions passed. Live speech, avatar and multilingual behavior not measured | Pass · mocked Engine and RTC | test/security.test.js, test/rtc-client.test.js, test/phase2-browser.test.js |
| I03 | Test default-off scribe, dual consent, refusal and withdrawal, STT lifecycle, captions, speaker mapping, duplicate and out-of-order packets, encryption, grounding, revisions, approval and retention | Only authorized inputs accepted and patients can view only approved summaries | Mocked provider and desktop doctor/mobile patient Chrome checks passed | Pass · mocked Agora/OpenAI | test/phase5.test.js, scripts/phase5-browser.js, REL-02 |
| I04 | Exercise WhatsApp opt-in and verification, STOP, withdrawal, templates, signed callbacks, quick replies, receipts and booking lifecycle notifications including follow-up and summary | Verify identity, template and signatures, deduplicate events and respect consent | Node and browser checks passed using provider stubs and signed synthetic webhooks | Pass · mocked Vobiz/Meta | test/phase6.test.js, test/phase8.test.js, scripts/phase6-browser.js |
| I05 | Exercise voice consent, destination and caller restrictions, agent start and PSTN requests, gateway callbacks, identity disclosure gate, outcomes, termination, retries and emergency stop | Correct sequencing and scoping, no detail release before confirmation, no duplicate dial after an unknown outcome | Node and Chrome dry-run workflows passed without external dialing | Pass · mocked Agora/Vobiz SIP | test/phase7.test.js, scripts/phase7-browser.js |
| I06 | Advance scheduler clock across default deadlines, short notice, attendance and appointment changes, lease expiry, retry and dry run. Use patient/admin controls in Chrome | Timed jobs deduplicate, stale jobs suppress, and dashboard actions preserve delivery policy | Simulated 24h, 2h and 15m timeline, follow-up, recovery, patient confirmation, admin pause/resume, preview and reconciliation passed | Pass · mocked delivery | test/phase8.test.js, scripts/phase8-browser.js |
| L01 | Two-person Agora RTC call with physical audio/video, interruption and renewal | Media flows both directions and safely recovers | RTC App ID and certificate unavailable for live verification | Blocked · live | RTC setup below |
| L02 | Live HealthBook booking through Engine v2, GPT-4o, Murf and Anam | Voice, avatar and structured proposal work in configured languages | Provider credentials unavailable | Blocked · live | HealthBook setup below |
| L03 | Live STT and doctor approval with consenting synthetic participants | Actual captions, provider lifecycle and stop are observed | STT and clinical provider configuration unavailable. Browser-relay integrity limitation remains | Blocked · live | REL-02 |
| L04 | One authorized WhatsApp test with an approved Utility template and callback | Message and signed receipt correlate with test booking | No authorized destination, approved tenant template or credentials verified | Blocked · live | REL-03 |
| L05 | One consented SIP call and callback through a provisioned relay | Authorized caller ID, lifecycle, disclosure gate and teardown verified | No authorization, consented destination or provider provisioning verified | Blocked · live | REL-03 |
| L06 | Run on physical tablet/mobile and alternate browser engines | Controls, permissions and media work on target hardware | Emulated viewport Chrome runs completed. Physical hardware and additional engines remain untested | Not Run · hardware |

## Security and release findings

| ID | Finding | Disposition |
|---|---|---|
| SEC-01 | Native HTML forms defaulted to GET if JavaScript did not handle submission. Passwords or contact details could land in URLs. | Fixed by giving all seven forms an explicit POST method. B07 verifies the actual browser fallback. |
| SEC-02 | Opaque HttpOnly/Strict session cookies, 30-minute idle and eight-hour absolute deadlines, account revocation, allowed origins, bounded JSON bodies, an explicit intent header and request limits protect authenticated workflows. Secure cookies are enforced in production configuration. | Controls passed local testing and source review. Sessions and rate limits are process-local. Validate HTTPS, actual proxy IP behavior and upstream limits before production. |
| SEC-03 | Appointment, MRN, RTC grants, drafts and approved summaries are owner/role scoped. User data is generally rendered as text, including escaped transcript text. CSP restricts framing, plugins, base and form targets. No script-src allowlist is configured. The icon CDN URL is unpinned. | Access checks passed. Evaluate a stricter script policy and pin static dependencies with live Agora compatibility coverage. This was a targeted review, with no comprehensive penetration test. |
| SEC-04 | Clinical text uses AES-256-GCM and notification destinations use a separate encryption key. Failure logs reviewed are generic. Git ignores the active environment/database paths, and a pattern scan found no standard credential signatures in tracked text. | Ordinary SQLite fields and backups need protected storage. Validate proxy/application log redaction and secret management, rotation, and retention with the deployment. The pattern scan does not establish the absence of all secrets. |
| REL-01 | The tracked legacy server contains ten demo-labeled patient-shaped records with contact and clinical fields. Static access through the active app is denied, but the historical source is still in Git. The label does not establish data provenance, and the legacy server uses separate, weaker access controls. | Keep the legacy server out of acceptance and deployment. Owner confirmation of synthetic provenance is required before repository exposure can be accepted. No values were copied and no legacy or history changes were made. |
| REL-02 | The authenticated doctor browser relays finalized STT packets. Backend scope checks and deduplication cannot independently authenticate Agora origin or guarantee capture completeness. | Production clinical authenticity needs independent evidence or a verified server-side ingestion path. Mocked checks establish application behavior only. |
| REL-03 | WhatsApp callback tests cover raw-body signature validation and tenant correlation. SIP tests cover the app-side relay credential and call metadata. Tenant template approvals, provider quotas, relay ingress source authentication, live calling and deliverability remain unverified. | Verify these separately on the authorized test tenant before enabling delivery. Mocked calls exercised bounded retries, rate caps and ambiguous-outcome deduplication. |
| REL-04 | SQLite uses WAL and transactional migrations. Queue state and leases persist across restarts. The real server restarts after SIGTERM, and provider recovery is covered by mocks. The entry point does not orchestrate a graceful provider drain. Sessions drop on process restart. | Operate one CityHealth process per SQLite database. Before launch, rehearse backup/restore, migrations, worker/provider outage recovery, key rotation, alerts and deletion across backups/providers. Multi-instance deployment needs shared session/rate limits and database-backed worker ownership. |

References: [OWASP session management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html), [SQLite backup API](https://sqlite.org/backup.html), [SQLite WAL](https://www.sqlite.org/wal.html), [Agora Web RTC quickstart](https://docs.agora.io/en/realtime-media/rtc/get-started-sdk/web?platform=web).

## Offline local acceptance

From the CityHealth-AI-v2 checkout, use Node.js 22.13 or later. The following zsh commands keep existing configuration and the development database untouched. The application commands use a fresh directory and clear inherited provider settings.

```sh
node --version
npm ci
cityhealth_repo="$PWD"
cityhealth_accept="$(mktemp -d /tmp/cityhealth-accept.XXXXXX)"
chmod 700 "$cityhealth_accept"
cd "$cityhealth_accept"
cityhealth_node() {
  env -i PATH="$PATH" HOST=127.0.0.1 PORT=3000 \
    CITYHEALTH_DATABASE_PATH="$cityhealth_accept/synthetic.sqlite" node "$@"
}
cityhealth_node "$cityhealth_repo/scripts/cityhealth-db.js" migrate
read -rs "cityhealth_admin_password?Synthetic administrator password: "
printf '%s' "$cityhealth_admin_password" |
  cityhealth_node "$cityhealth_repo/scripts/cityhealth-db.js" bootstrap-admin phase9-admin 'Synthetic Administrator'
read -rs "cityhealth_patient_password?Synthetic patient password: "
read -rs "cityhealth_doctor_password?Synthetic doctor password: "
printf '%s\n%s\n' "$cityhealth_patient_password" "$cityhealth_doctor_password" |
  cityhealth_node "$cityhealth_repo/scripts/cityhealth-db.js" seed
unset cityhealth_admin_password cityhealth_patient_password cityhealth_doctor_password
cityhealth_node "$cityhealth_repo/server.js"
```

Use a different password of at least 16 characters for each prompted account. Open http://127.0.0.1:3000. Sign in as synthetic-patient and synthetic-doctor-general in separate browser profiles, and as phase9-admin for /admin/reminders or the authenticated GET /api/admin/reminders endpoint. The scheduler and provider channels are off for this setup. The fixture exercises schedule preview, pause and reconciliation using simulated delivery. To provision additional accounts, use the [administrator API](README.md#provision-accounts).

In another terminal from the repository root run:

```sh
npm test
npm audit
find backend js scripts test -name '*.js' -print0 | xargs -0 -n1 node --check
node --check server.js
cityhealth_pw="$(mktemp -d /tmp/cityhealth-playwright.XXXXXX)"
npm install --prefix "$cityhealth_pw" playwright-core@1.66.0
export CITYHEALTH_PLAYWRIGHT="$cityhealth_pw/node_modules/playwright-core"
export CITYHEALTH_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export CITYHEALTH_PHASE9_EVIDENCE="$PWD/data/phase9-evidence"
for cityhealth_phase in 5 6 7 8 9; do
  node "scripts/phase$cityhealth_phase-browser.js" || break
done
```

Use the B01–B06 procedure column for manual checks. Use the earliest general-practitioner slot to verify join eligibility close to the start; the automated suite uses synthetic clocks. Screenshots and summary logs from this run are in the local, ignored data/phase9-evidence directory. The patient profile values are masked in screenshots.

## Separately authorized live acceptance

Use another isolated database and a permission-restricted .env in that acceptance directory. Start with node "$cityhealth_repo/server.js" from there so dotenv reads the acceptance settings. Keep provider credentials in backend configuration. Keep the scheduler and outbound channels off until their respective tests are authorized. Record outcomes without credentials, tokens, contact numbers or transcripts.

- **Agora RTC.** Supply AGORA_APP_ID and AGORA_APP_CERTIFICATE from a token-enabled test project. Follow the [two-browser sequence](README.md#two-browser-manual-smoke-test) for audio-only, two-way media, toggles, renewal, network interruption, leave and assigned-doctor completion.
- **HealthBook AI.** Also supply AGORA_CUSTOMER_ID, AGORA_CUSTOMER_SECRET, OPENAI_API_KEY, MURF_API_KEY, MURF_VOICE_ID, ANAM_API_KEY and ANAM_AVATAR_ID. Open **Talk to HealthBook AI** as the synthetic patient. Check voice, avatar, supported languages, the RTC proposal message and explicit confirmation before booking.
- **Clinical scribe.** Provision Agora STT, set CITYHEALTH_SCRIBE_ENABLED and CITYHEALTH_CLINICAL_KEY, and configure the clinical OpenAI key. Follow the [scribe setup and lifecycle](README.md#phase-5--optional-clinical-scribe) with two synthetic participants. Observe start/stop independently and test refusal and withdrawal in separate calls.
- **WhatsApp.** Set Vobiz account/channel/WABA and phone IDs, signing secret, data key, HTTPS webhook and approved Utility templates using [Phase 6 setup](README.md#vobiz-setup). Start with dry run. After template and destination authorization, send one explicitly authorized test message and verify the signed callback and STOP.
- **SIP.** Provision Agora PSTN Gateway, Engine v2 tools, Vobiz outbound trunk and caller ID, authenticated relay and consented test allowlist using [Phase 7 setup](README.md#architecture-and-provisioning). Begin with dry run. After explicit live-call authorization, run one call and verify the signed-in disclosure gate, callback relay, emergency stop and teardown.

Proceed with synthetic local user acceptance. Establish legacy data provenance, complete live-provider and physical-device verification, and address the production operational and clinical integrity gates before public release or use with patient data.
