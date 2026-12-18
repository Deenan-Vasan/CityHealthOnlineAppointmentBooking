# Callback-free PSTN confirmation acceptance

This runbook is for one separately approved synthetic appointment-confirmation call from the isolated Mac application on port 3002. Preparation ends before EC2 changes or a live window. Keep PSTN, WhatsApp delivery and clinical scribe off until the relevant separate authorization. The existing shared logging remediation has its own runbook and is outside this procedure.

The outbound adapter omits `webhook_url`. The PSTN Gateway acknowledges a connected call with a provider call ID. CityHealth persists it without advancing to `answered` or revealing appointment details. CityHealth then verifies the assigned numeric PSTN UID in the exact RTC channel using the same App ID. The role must be a communication user or broadcasting host and the reported join must follow this attempt's dial request. No provider query result means no details. A consistent absence gets a short retry window. Authentication errors, malformed or inconsistent responses, consent withdrawal and authorization expiry close the attempt without disclosure.

## 1. Independent provider and local preflight

- Keep the verified AstroVani App ID match, imported PSTN Basic authorization, `AREA_CODE_AS` and deployed SIP transport and SRTP for the isolated service. Keep the existing single approved synthetic handset. Get independent confirmation that the caller ID is permitted for outbound use and the trunk can terminate calls in India. A read-only RTC query does not test either Vobiz permission.
- The documented participant query is `GET https://api.agora.io/dev/v1/channel/user/property/{appid}/{uid}/{channelName}` or the corresponding `api.sd-rtn.com` host selected by `AGORA_API_BASE`. It uses HTTPS Basic authentication with the Agora Customer ID and Customer Secret used by outbound Engine operations, with the existing outbound credential override if configured. It does not use the PSTN Basic credential, RTC token or App Certificate. The empty-channel preflight returned HTTP 200 and `success: true` with `in_channel: false` for the configured isolated project. That verifies access and the negative response shape. The exact positive PSTN UID observation remains part of controlled live acceptance.
- The application uses a 45-second outbound HTTP deadline, a 90-second provider maximum duration, a 15-second participant observation window after the provider receipt, and a 180-second attempt lease. It retries a known call's `endcall` and Engine cleanup while the attempt remains open. A successful `endcall` or a provider 404 for the persisted call ID is recorded as termination evidence. An unknown call ID cannot be looked up by RTC channel. An ambiguous dial keeps outcome `unknown`, stops the agent and holds the attempt for 165 seconds from submission (45 + 90 + 30). After the hold and verified agent shutdown, closure is recorded separately as assumed expiry and `pstn_ended` stays false. The hold is a conservative operating bound, not proof of when remote ringing or media stopped. Confirm the provider's maximum setup/duration behavior before authorizing the test. Keep the one-attempt budget consumed even after an uncertain attempt.
- Confirm loopback port 3004 is healthy and EC2 reverse port 13004 is bound only to loopback. Port 13003 is unused by this architecture. Check the original app on ports 3000 and 3002 individually. Do not forward port 3002.
- Use a private disposable database copy for automated or live acceptance. Run `PRAGMA integrity_check` and `PRAGMA foreign_key_check` and verify schema 11 on the isolated copy before calling. Keep a backup before any migration. The existing HealthBook booking consent, schedule, booking-age and one-attempt protections still apply.

Provider contracts: [Query user status](https://docs.agora.io/en/api-reference/api-ref/rtc/query-user-status), [Outbound PSTN](https://github.com/AgoraIO-Solutions/pstn-doc#outbound-pstn), [End Call](https://github.com/AgoraIO-Solutions/pstn-doc#end-call), [Engine custom tools](https://docs.agora.io/en/ai/build/tools/custom-tools).

## 2. Tools-only ingress — manual after EC2 approval

Keep the shared Nginx logging configuration and app error logging intact. Neither the CityHealth installation nor its normal HTTP redirect, TLS, WebSockets or AstroVani's virtual host is replaced. The two HTTPS POST endpoints forward through EC2 `127.0.0.1:13004`. They use fixed literal paths, a call-scoped bearer header, a request header allowlist, a small body limit and location-only access log suppression. Session cookies and forwarding headers are stripped. No gateway URL or provider lifecycle ingress is needed.

Run this **read-only** inspection on EC2 first. Verify that the inherited log formats do not record Authorization, body, or arbitrary headers. Review error/debug logs and each default server's early rejection behavior, alternate upstreams, request inspection, APM and Mac logs. A format recording ordinary URLs does not by itself expose a fixed-path tool bearer. If an ingress or collector can record Authorization or bodies, or if you cannot verify its policy, stop before serving live credentials.

```sh
sudo ss -H -ltnp '( sport = :80 or sport = :443 or sport = :3000 or sport = :13004 )'
curl -sS -o /dev/null -w 'Existing restricted tool proxy HTTP %{http_code}\n' http://127.0.0.1:13004/
sudo nginx -t >/dev/null 2>&1
```

Expected proxy root is HTTP 404. Use the existing redacted inventory in `docs/pstn-shared-edge/nginx-inventory.awk` if desired. It identifies locations to review privately without printing credentials. Ensure that no tool routes, shared maps or obsolete logging remediation from the previous architecture are already installed. If present, stop and reconcile ownership and rollback before staging.

**Configuration changes.** Run from the repository root on the Mac only after EC2 approval. Take the two shared snippets from the reviewed committed version, so uncommitted logging remediation files are excluded.

```sh
(
  set -eu
  admin="${CITYHEALTH_EC2_ADMIN:?Set the authorized EC2 admin SSH alias}"
  umask 077
  stage="$(mktemp -d)"
  trap 'rm -rf "$stage"' EXIT
  git show 83d00ff:docs/pstn-shared-edge/cityhealth-voice-maps.conf >"$stage/cityhealth-voice-maps.conf"
  git show 83d00ff:docs/pstn-shared-edge/cityhealth-voice-proxy.inc >"$stage/cityhealth-voice-proxy.inc"
  cp docs/pstn-tools-edge/cityhealth-tools-{http,https}.inc "$stage/"
  ssh "$admin" 'umask 077; mkdir -p "$HOME/cityhealth-tools-stage"'
  scp "$stage/"*.inc "$stage/cityhealth-voice-maps.conf" "$admin:cityhealth-tools-stage/"
)
```

On EC2, ensure the callback paths are unused and the targets are absent. Then stage only these CityHealth files:

```sh
test ! -e /etc/nginx/conf.d/10-cityhealth-voice-maps.conf &&
test ! -e /etc/nginx/cityhealth-tools-edge
```

```sh
sudo install -d -m 0700 /root/cityhealth-voice-backups
backup="/root/cityhealth-voice-backups/tools-only.$(date -u +%Y%m%dT%H%M%SZ).conf"
sudo cp -a /etc/nginx/conf.d/cityhealth.conf "$backup"
printf 'Keep this rollback file: %s\n' "$backup"
sudo install -d -m 0755 /etc/nginx/cityhealth-tools-edge
sudo install -m 0644 "$HOME/cityhealth-tools-stage/cityhealth-voice-maps.conf" /etc/nginx/conf.d/10-cityhealth-voice-maps.conf
sudo install -m 0644 "$HOME"/cityhealth-tools-stage/*.inc /etc/nginx/cityhealth-tools-edge/
sudoedit /etc/nginx/conf.d/cityhealth.conf
```

Insert the first line in the existing **HTTP** CityHealth server before its redirect. Insert the second in its **HTTPS** server before server-level rewrites. The includes must be inside their respective server blocks. Preserve other server blocks and existing application routes.

```nginx
include /etc/nginx/cityhealth-tools-edge/cityhealth-tools-http.inc;
include /etc/nginx/cityhealth-tools-edge/cityhealth-tools-https.inc;
```

Validate the staged config, listen addresses and routes privately. Proceed with a graceful reload only when the inspection is complete and EC2 approval is in place. Then run canaries before activating any live window.

```sh
sudo nginx -t >/dev/null 2>&1 && sudo systemctl reload nginx && sudo systemctl is-active nginx
```

### Disposable authentication canary

Run from the Mac while delivery remains off. The canary sends only a synthetic marker, a deliberately malformed Authorization header, a synthetic bearer derived from the marker, and synthetic request bodies. Check both markers in every inventoried local or remote sink after buffering/ingestion. Commands emit statuses only. Do not run a valid call-scoped credential through a request inspector. The checker also puts its synthetic bearer before a duplicate Host header to exercise early HTTP/1.1 rejection. Verify that marker is absent from all sinks.

```sh
marker="cityhealth-tools-$(openssl rand -hex 12)"
bearer_canary="$(printf '%s' "$marker" | openssl dgst -sha256 | awk '{print $NF}')"
CITYHEALTH_TOOLS_CANARY_MARKER="$marker" node scripts/check-pstn-tools-edge.js
ssh "${CITYHEALTH_EC2_ADMIN:?Set the authorized EC2 admin SSH alias}" "sudo -n bash -s -- $marker $bearer_canary" <<'SH'
set -euo pipefail
marker="$1"
bearer="$2"
[[ "$marker" =~ ^cityhealth-tools-[a-f0-9]{24}$ && "$bearer" =~ ^[a-f0-9]{64}$ ]]
if grep -arlF -e "$marker" -e "$bearer" /var/log/nginx >/dev/null; then
  printf 'Synthetic tool credential or body marker was captured. Stop.\n' >&2
  exit 1
else
  code=$?
  if [ "$code" -ne 1 ]; then exit "$code"; fi
fi
matches="$(journalctl -u nginx --since '30 minutes ago' --no-pager | awk -v marker="$marker" -v bearer="$bearer" 'index($0,marker) || index($0,bearer) {n++} END {print n+0}')"
test "$matches" -eq 0
printf 'No synthetic marker was found in the standard Nginx sinks checked.\n'
SH
```

Run the same fixed-string search for both values in the isolated backend and Mac tool proxy logs, including upstream collectors. For CloudWatch or another external collector, use its approved private console and return counts only. Recheck normal public homepage, HTTP redirect, existing WebSocket and AstroVani baselines. If the canary is found, an endpoint falls through, or an audit sink cannot be verified, stop and remove the tools-only routes. Do not disable shared or application error logging to work around a failed gate.

## 3. Isolated runtime settings and controlled test — separate live approval

Before activation, the operator can privately stage `CITYHEALTH_DEV_PSTN_CALLBACK_FREE=true`, `CITYHEALTH_DEV_PSTN_SAME_ORIGIN=false` and `CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN=https://cityhealth.agoraaidemo.in` in the isolated port-3002 environment. The optional Gateway callback URL is ignored in callback-free mode. Preserve old callback settings for rollback. Do not touch the original application environment, database, WhatsApp proxy or ngrok. Keep `CITYHEALTH_DEV_PSTN_FROM` blank, gateway delivery disabled and all unrelated schedules off. Use the package version that includes migration 011.

After the caller ID, India termination, setup timeout and tools canary gates pass, obtain explicit approval for the synthetic booking and one test call. Then follow the existing bounded booking procedure in [PSTN acceptance](../pstn-acceptance.md#test-a--booking-confirmation-call), adding the callback-free settings above. Set `CITYHEALTH_DEV_PSTN_KIND=confirmation`, `CITYHEALTH_DEV_PSTN_LIMIT=1`, and a fresh 30-minute UTC window. Enable voice and its scheduler only for that window, keep scheduled WhatsApp and scribe disabled, and reload only the isolated service. Use independent voice consent and book one new synthetic appointment through HealthBook. The job is due 60 seconds after the booking commits.

Record exactly one dial and the persisted provider acceptance. Confirm no appointment details before the exact RTC UID is verified. Verify two-way audio, correct synthetic appointment details, verbal acknowledgement, outcome storage, goodbye, provider termination response and Engine shutdown. A booking acknowledgement must not record attendance. If the provider response is uncertain, cancel the live window, preserve the unknown outcome and never submit a second dial. After cleanup, clear the window start, disable voice and its scheduler and reload the isolated application. No lifecycle or DTMF callback acceptance is implied by this test.

## 4. Rollback — manual EC2 changes

Keep delivery off. Restore only the named CityHealth config and remove the new includes. If there have been intervening edits, remove only these two CityHealth includes via `sudoedit` and retain those changes.

```sh
(
  set -eu
  sudo cp -a "${backup:?Set to the printed tools-only backup file}" /etc/nginx/conf.d/cityhealth.conf
  sudo rm /etc/nginx/conf.d/10-cityhealth-voice-maps.conf
  sudo nginx -t >/dev/null 2>&1
  sudo systemctl reload nginx
  sudo rm /etc/nginx/cityhealth-tools-edge/cityhealth-{tools-http,tools-https,voice-proxy}.inc
  sudo rmdir /etc/nginx/cityhealth-tools-edge
)
```

Restore only the isolated settings adjusted for the test if needed. Recheck the original application and AstroVani baselines and leave existing tunnels and logging in place.
