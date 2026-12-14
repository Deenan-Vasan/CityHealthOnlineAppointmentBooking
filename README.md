# CityHealth AI v2

Phase 1 secures the existing website and voice workflow. Run with Node.js 22 for local development.

```sh
npm ci
cp .env.example .env
npm start
```

Open http://localhost:3000. The public website, doctor roster, manual date and slot selection, and scripted booking demo work without Agora credentials. They use a sample schedule. Neither voice nor manual confirmation reserves an appointment or sends reminders. `npm run dev` restarts the server on changes using Node's watch mode.

## Accounts and sessions

There are no default accounts, public sign-up, or patient records in the active server. Provision accounts through `CITYHEALTH_ACCOUNTS_JSON` in the ignored `.env` or the deployment's secret store. Use synthetic users in development. Store hashes only. In Bash or zsh:

```sh
read -rs cityhealth_password
printf '%s' "$cityhealth_password" | node scripts/hash-password.js
unset cityhealth_password
```

Set `CITYHEALTH_ACCOUNTS_JSON` to a single-line JSON array. This is a shape example. Replace the password field with the generated hash before startup.

```dotenv
CITYHEALTH_ACCOUNTS_JSON='[{"id":"synthetic-patient","username":"demo-patient","displayName":"Demo patient","role":"patient","password":"REPLACE_WITH_GENERATED_HASH"}]'
```

IDs and usernames are unique. Supported role names are `patient`, `doctor`, and `administrator`. All can sign in. Only patients can start a booking or widget voice session or fetch their own minimal profile. An administrator does not automatically receive clinical or RTC access. A future consultation endpoint should load a scheduled appointment from trusted storage and authorize the assigned patient or doctor with `canAccessAppointment` before creating a room with separate participant identities.

Deploy behind HTTPS with `NODE_ENV=production` and exact HTTPS origins in `ALLOWED_ORIGINS`. Production enforces an HttpOnly, Secure, SameSite=Strict host-only cookie. Local HTTP uses the same policy without Secure and binds to loopback. The API requires a custom header on JSON mutations. Sessions expire after 30 idle minutes or eight hours. Sessions, rate limits, and room grants are single-process, in-memory state. A restart signs users out. Use infrastructure-level rate limiting if requests pass through a shared proxy. Configure a shared store and account lifecycle management before deploying across multiple instances.

## Live voice configuration

| Variable | Purpose |
|---|---|
| `AGORA_APP_ID`, `AGORA_APP_CERTIFICATE` | Sign AccessToken2 RTC grants. Enable token authentication on the Agora project. |
| `AGORA_CUSTOMER_ID`, `AGORA_CUSTOMER_SECRET` | HTTP Basic credentials for Conversational AI v2 REST calls. |
| `OPENAI_API_KEY` | GPT-4o Chat Completions. |
| `ANAM_API_KEY`, `ANAM_AVATAR_ID` | Anam avatar. `ANAM_AVATAR_RTC_UID` is optional and defaults to the existing numeric avatar identity. |
| `MURF_API_KEY`, `MURF_VOICE_ID` | Murf FALCON speech synthesis. |
| `AGORA_API_BASE` | Optional. Use the default `https://api.agora.io` or documented regional base `https://api.sd-rtn.com`. |

The browser requests a server-assigned channel and numeric UID via authenticated `POST /api/token`. Renewal reuses the assigned room and UID. The browser RTC grant lasts up to ten minutes and the voice room up to one hour. Closing the room or signing out blocks renewal. Already issued RTC tokens can remain valid until expiry. The agent and Anam avatar use separate channel-bound RTC grants. The browser never receives them. OpenAI and Murf use their provider keys. RTM stays disabled because the site uses RTC data-stream transcripts and `_publish_message` signals. A static `ANAM_AVATAR_AGORA_TOKEN` is no longer used. The active agent joins only the allocated channel and subscribes to the assigned patient UID. Agent REST responses are projected before returning them, and the Agora join requests opt out of Agora interaction retention. Live voice still sends audio, transcript and symptom content to configured providers. Confirm contractual and deployment privacy requirements before using real patient information.

[Agora AccessToken2](https://docs.agora.io/en/realtime-media/rtc/build/authenticate-users/deploy-token-server) · [Agora Web RTC API](https://api-ref.agora.io/en/video-sdk/web/4.x/interfaces/iagorartcclient.html) · [Conversational AI v2 join](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/join) · [REST authentication](https://docs.agora.io/en/api-reference/api-ref/conversational-ai/authentication) · [Anam](https://docs.agora.io/en/ai/models/avatar/anam) · [Murf](https://docs.agora.io/en/ai/models/tts/murf)

## Nested copy

The tracked `CityHealthOnlineAppointmentBooking-main/` folder is a legacy duplicate from the original GitHub snapshot. The active server's static allowlist, routes, scripts and tests use the outer application only. The duplicate can be removed in a separate change once downstream deployments are confirmed to use the top-level `server.js`. Do not run or deploy the legacy copy. It still contains the historical fixtures, whose provenance has not been verified. This change leaves the nested copy and repository history intact.

## Tests

```sh
npm test
npm audit
```

The suite uses synthetic accounts, local HTTP, locally signed test tokens, and a mocked Agora REST boundary. It requires no provider credentials. The live browser-to-Agora media path and provider availability require a configured Agora project and provider accounts, plus a microphone and a supported browser.
