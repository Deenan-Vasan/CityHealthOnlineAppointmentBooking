# Controlled PSTN acceptance on port 3002

Keep the isolated scheduler and outbound voice disabled until the operator approves a specific live test. Keep WhatsApp held or disabled, leave its transactional window blank, and keep clinical scribe disabled. Use the existing synthetic patient and the registered handset ending in 8989. Record independent AI voice consent in the patient dashboard before the booking. The demo can accept that consent while outbound calling is disabled.

## Readiness checklist

- Confirm the Agora project is provisioned for Engine v2 custom tools and PSTN Gateway. Set the gateway-issued Basic authorization in `AGORA_PSTN_AUTHORIZATION` and select the provisioned `AGORA_PSTN_REGION`. Confirm the project App Certificate and Engine credentials separately. [Agora Engine v2](https://docs.agora.io/en/api-reference/api-ref/conversational-ai) · [Agora PSTN Gateway](https://github.com/AgoraIO-Solutions/pstn-doc#outbound-pstn)
- Verify outbound termination, caller ID authorization, allowed destinations and carrier authentication in the Vobiz SIP console. Supply `VOBIZ_SIP_HOST`, `VOBIZ_SIP_PORT`, `VOBIZ_SIP_TRANSPORT`, `VOBIZ_SIP_USERNAME`, `VOBIZ_SIP_PASSWORD` and `VOBIZ_SIP_CALLER_ID`. Set `CITYHEALTH_OUTBOUND_VOICE_COUNTRY_PREFIXES` and set `CITYHEALTH_OUTBOUND_VOICE_TEST_NUMBERS` to the same single E.164 number as `CITYHEALTH_DEV_NOTIFICATION_RECIPIENTS`. [Vobiz SIP documentation](https://www.vobiz.ai/docs/trunks)
- Provision separate HTTPS origins for the public Engine tool endpoints and trusted gateway relay. Set `CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN` and `CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL`. Set distinct private `CITYHEALTH_OUTBOUND_VOICE_CONTROL_SECRET` and `CITYHEALTH_OUTBOUND_VOICE_GATEWAY_RELAY_SECRET`. The gateway relay must verify provider ingress before attaching its bearer credential. The existing WhatsApp-only ngrok proxy does not serve these voice endpoints. [Agora custom tools](https://docs.agora.io/en/ai/build/tools/custom-tools) · [Gateway webhooks](https://github.com/AgoraIO-Solutions/pstn-doc#webhook-events)

## Reuse the AstroVani gateway and SIP trunk

From the directory containing the isolated port 3002 `.env`, run `node /absolute/path/to/CityHealth-AI-v2/scripts/configure-demo-pstn.js`. It sets the Asia gateway endpoint, the exact existing test handset and the India country allowlist. It generates three distinct private CityHealth secrets if absent. The command leaves live switches off.

If the AstroVani server settings are available through an authorized export, use a local file with permissions 600 containing only `AGORA_APP_ID`, `AGORA_PSTN_AUTH`, `AGORA_PSTN_SIP`, `VOBIZ_FROM_NUMBER`, and any explicit `AGORA_PSTN_REGION` or `AGORA_PSTN_ENDPOINT` overrides. Pass that file as the script's sole argument. The script compares App IDs before import and writes only the scoped gateway and parsed SIP settings. It preserves the deployed port, transport and explicit SRTP option through `VOBIZ_SIP_SRTP`. Keep the export and all URL secrets out of chat, shell arguments, history, logs and Git. The script argument is the file path. Confirm the caller ID and India termination authorization against the working configuration before approving a call. [AstroVani reference recipe](https://recipes.agora.io/recipes/astrovani)

### Synthetic demo secret-URL fallback

Use provider-authenticated ingress when it is available. For the isolated synthetic demo, the documented unsigned AstroVani gateway pattern can use two dedicated HTTPS vhosts forwarded to the separate local listeners from `scripts/pstn-demo-proxy.js`. Start it from the isolated environment after confirming ports are free. The listeners bind only to loopback and expose neither the dashboard nor private APIs.

The [shared HTTPS edge procedure](pstn-shared-edge/README.md) documents an explicit port-3002-only exception for `cityhealth.agoraaidemo.in`. Use it only after validating request logging, route isolation and TLS on the actual edge. The same-origin option does not replace separate origins for other environments.

| HTTPS role | Loopback upstream | Public routing |
| --- | --- | --- |
| Gateway relay | `127.0.0.1:3003` | Permit only `POST /pstn/<CITYHEALTH_DEV_PSTN_GATEWAY_PATH_SECRET>`. Set the full private URL as `CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL`. |
| Engine tools | `127.0.0.1:3004` | Permit only `POST /webhooks/outbound-voice/details` and `POST /webhooks/outbound-voice/outcome`. Set the origin as `CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN`. |

Use HTTPS with a trusted certificate and no redirects or caching. The gateway prefix and path must be forwarded unchanged. For the dedicated gateway vhost, turn off access logs and discard URI-bearing error logs (for example, nginx `access_log off;` and `error_log /dev/null crit;` in its server block). Disable request inspection and tracing at every edge hop, including any tunnel or CDN, so the gateway URL and Engine Authorization header cannot be recorded. Return 404 for other paths and keep the existing WhatsApp proxy separate.

For ngrok, a standard HTTP endpoint stores request paths in the cloud Traffic Inspector even with local inspection and full capture disabled. Use two distinct approved hostnames and TLS passthrough with termination at your own logging-disabled HTTPS edge, or serve the two HTTPS vhosts directly. Verify domain and endpoint entitlements before provisioning. [ngrok request metadata](https://ngrok.com/docs/gateway/security-dev-productivity/what-data-ngrok-can-see) · [ngrok TLS endpoints](https://ngrok.com/docs/gateway/endpoints/tls)

The secret URL provides bearer authentication. It does not cryptographically prove that a request came from Agora. The relay validates the path secret in constant time, strips inbound authorization, and sends only the internal bearer to CityHealth. CityHealth still requires a matching persisted demo attempt, project, destination, caller, channel/UID and provider call ID where applicable, and rejects stale or backwards events. The Engine routes forward their own call-scoped bearer and do not accept the relay bearer. Outside isolated demo mode, the secret-path relay is unavailable.

## Test A — Booking confirmation call

1. After explicit approval, choose the UTC start with milliseconds and set `CITYHEALTH_DEV_PSTN_FROM`, `CITYHEALTH_DEV_PSTN_KIND=confirmation`, `CITYHEALTH_DEV_PSTN_LIMIT=1` and `CITYHEALTH_DEV_PSTN_MINUTES=30`. Use a start inside the patient's allowed calling hours.
2. For this window only, set `CITYHEALTH_OUTBOUND_VOICE_ENABLED=true`, `CITYHEALTH_OUTBOUND_VOICE_LIVE_AUTHORIZED=true`, `CITYHEALTH_OUTBOUND_VOICE_DRY_RUN=false`, `CITYHEALTH_REMINDERS_ENABLED=true`, `CITYHEALTH_REMINDERS_DRY_RUN=false` and `CITYHEALTH_REMINDER_WHATSAPP_ENABLED=false`. Verify the emergency switch is clear and reload only port 3002.
3. After the window opens, book a fresh synthetic appointment through HealthBook. Verify the job is due 60 seconds after commit. Worker polling can add a dispatch delay. Answer on the allowlisted handset, verify two-way audio, ask the agent to repeat the doctor, date, local time and consultation type, then acknowledge the booking and verify the polite goodbye and disconnect. The active call does not need dashboard verification in this window.
4. Correlate the booking, job and call in the dashboard and isolated SQLite history. Match the local call ID, attempt number, Engine agent ID and gateway call ID against sanitized logs. Check for one attempt, one outbound request, bridge and hangup events, closed PSTN and agent resources, and no attendance record from the booking acknowledgement. If the gateway response is uncertain, reconcile existing IDs and callbacks. No redial is authorized.

## Test B — Appointment reminder call

Get separate approval and use a fresh UTC start with `CITYHEALTH_DEV_PSTN_KIND=reminder` and limit one. Book a fresh synthetic slot after that start. Choose a slot whose 30-minute reminder falls inside the window and the patient's calling hours. Use the normal clock and leave existing appointments alone. Answer on the allowlisted handset and verify two-way audio, the current appointment time and timezone, actual minutes remaining, and termination. Use the same history and cleanup checks as Test A. The regression suite covers the separate case in which acknowledging a booking leaves the reminder eligible.

To end either window early, set `CITYHEALTH_OUTBOUND_VOICE_EMERGENCY_STOP=true` and reload only port 3002, retaining credentials for cleanup. After cleanup, clear `CITYHEALTH_DEV_PSTN_FROM`, disable live voice and the scheduler, and reload the isolated service. Time expiry and the attempt cap also prevent additional calls.
