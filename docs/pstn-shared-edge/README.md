# Shared CityHealth HTTPS edge for synthetic PSTN acceptance

The existing certificate and DNS record for `cityhealth.agoraaidemo.in` can serve both callbacks. They share the application's browser origin, so the existing separate-origin policy remains the default. The exception requires `CITYHEALTH_DEV_PSTN_SAME_ORIGIN=true`, the isolated non-production mobile demo on Mac port 3002, and three distinct secrets. It can be staged with delivery off. The existing allowlist, explicit consent, bounded acceptance window and attempt limit still apply to any subsequently authorized call.

| Ingress | EC2 loopback | Mac service | Authentication |
| --- | --- | --- | --- |
| HTTPS POST to the existing secret path under `/pstn/` | `127.0.0.1:13003` | `127.0.0.1:3003` | Private path at the Mac relay, then a separate internal bearer. The backend checks the persisted attempt identity and event order. |
| HTTPS POST to `/webhooks/outbound-voice/details` or `/webhooks/outbound-voice/outcome` | `127.0.0.1:13004` | `127.0.0.1:3004` | Call-scoped bearer verified by the isolated backend. |
| Existing application paths | Existing EC2 application | Existing EC2 application | Existing application and WebSocket handling. |

The private gateway URL is a bearer credential. Possession of it does not prove the sender is Agora. Replay and call correlation remain in the backend. The edge drops browser-marked requests and forwards neither session cookies nor browser and forwarding headers. It exposes no CORS permissions, suppresses response cookies and marks responses as non-cacheable. Same-origin code can try to initiate requests. Browser headers and cookie policies do not establish caller identity. Keep callback credentials out of front-end configuration, links, browser history and service workers. The public dashboard remains the EC2 application. Use the local port-3002 dashboard for the isolated acceptance booking.

## 1. Read-only EC2 preflight

Run on the authorized EC2 host.

```sh
sudo ss -H -ltnp '( sport = :80 or sport = :443 or sport = :3000 or sport = :13003 or sport = :13004 )'
curl -sS -o /dev/null -w 'Gateway restricted root HTTP %{http_code}\n' http://127.0.0.1:13003/
curl -sS -o /dev/null -w 'Tools restricted root HTTP %{http_code}\n' http://127.0.0.1:13004/
sudo nginx -t >/dev/null 2>&1 && printf 'Nginx configuration check passed.\n'
```

The reverse listeners must be the existing SSH sockets on IPv4 loopback only, and both roots must return 404. Keep using the existing SSH sessions. If they are lost, reestablish them from the Mac with the approved restricted account and dedicated key. Do not add any security-group rules or other forwards.

```sh
ssh -NT -i "$HOME/.ssh/cityhealth-tunnel" -o IdentitiesOnly=yes \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 \
  -R 127.0.0.1:13003:127.0.0.1:3003 -R 127.0.0.1:13004:127.0.0.1:3004 \
  cityhealth-tunnel@13.201.36.7
```

On the Mac, record public status baselines before editing Nginx. Check the existing application WebSocket in the usual acceptance client if a WebSocket route is in use.

```sh
curl -sS -o /dev/null -w 'Homepage HTTP %{http_code}, TLS verify %{ssl_verify_result}\n' https://cityhealth.agoraaidemo.in/
curl -sS -o /dev/null -w 'Ordinary HTTP redirect %{http_code}\n' http://cityhealth.agoraaidemo.in/
```

### Logging and routing gate

Run the following from the repository root on the Mac with the authorized administrative SSH alias. These commands perform inspection and synthetic GET probes. They do not edit the EC2 configuration or reload services. They require a noninteractive administrative `sudo` path for the inventory. If the alias or access is unavailable, have the EC2 operator run them in the existing authorized admin session.

```sh
ssh "${CITYHEALTH_EC2_ADMIN:?Set the authorized EC2 admin SSH alias}" \
  "sudo -n bash -o pipefail -c 'exec 3<&0; nginx -T 2>/dev/null | awk -f /dev/fd/3'" \
  < docs/pstn-shared-edge/nginx-inventory.awk
ssh "$CITYHEALTH_EC2_ADMIN" 'python3 -' < docs/pstn-shared-edge/probe-early-requests.py
```

The inventory prints directive names, file and line references, listener addresses, log sink types, and known vhost and upstream roles. It does not dump configuration values. Use it to locate the main, `http`, `server` and `location` logging directives and to follow `include` chains. For each bound address and port, identify the explicit default server, or the first server in effective configuration order if no default is declared. Inspect IPv4 and IPv6 where both are enabled. Resolve the actual formats, sinks and inheritance for the CityHealth servers and each applicable default privately on EC2. Also review `nginx -V` privately for compiled modules and the default log locations. Treat an unclassified location, inherited filter, alternate listener or unidentifiable log destination as unresolved. The inventory is a line-oriented aid. It does not parse arbitrary Nginx syntax or establish that logging is safe.

Run these additional read-only commands on EC2. Compare the routing baselines after any graceful reload. `systemctl show` intentionally requests unit names and file locations without printing service environments or command lines.

```sh
sudo systemctl show nginx -p MainPID -p FragmentPath -p DropInPaths -p ActiveState
sudo systemctl list-units --type=service --state=running --no-pager --no-legend | \
  awk 'tolower($1) ~ /(nginx|haproxy|envoy|caddy|traefik|cloudwatch|fluent|filebeat|vector|datadog|otel|rsyslog|syslog|audit)/ {print $1}'
for site in cityhealth.agoraaidemo.in astrovani.agoraaidemo.in; do
  curl -sS --max-time 5 --resolve "$site:443:127.0.0.1" -o /dev/null \
    -w "$site HTTP %{http_code}, TLS verify %{ssl_verify_result}\n" "https://$site/"
done
curl -sS --max-time 5 -o /dev/null -w 'EC2 app :3000 HTTP %{http_code}\n' http://127.0.0.1:3000/
```

The synthetic probe covers malformed request lines, missing or duplicate Host headers, invalid path encoding and the default TLS listener without SNI. It prints only status or connection outcomes. If a configured listener does not bind loopback, adapt the probe address privately to that listener before drawing conclusions. The probe uses one fixed disposable marker and never reads any environment or credentials. Search under the log gate below **before** installing or publishing anything. Check the following:

- The named TLS vhost owns the existing certificate, and the named HTTP vhost handles its redirect. Check that the includes below are parsed inside those two server blocks. Review inherited rewrites, proxy error interception, `error_page` redirects and auth subrequests. Callback rejections must terminate locally. Stop if a global or inherited rule can send them to application locations, redirect them or override the routing guard.
- The two includes disable access logging and discard URI-bearing error logging for the CityHealth server blocks. This intentionally changes the CityHealth vhost's logging during acceptance. Check for per-location logging overrides, debug connections, rewrite logging, custom audit modules and tracing. Pay particular attention to default servers or other listeners handling failures **before** Nginx selects the named vhost. They must not record a request URI or headers in those failure paths. Per-location logging controls alone cannot protect those paths. Do not change AstroVani or shared defaults on this approval. If those defaults would capture the credentials or cannot be verified, stop and keep the callback routes unpublished.
- Confirm any load balancer, CDN, WAF, request inspector, SSH monitoring, Mac proxy, application collector and provider diagnostics on this path do not retain request targets, headers or bodies. A successful Nginx test cannot verify external capture. Keep the WhatsApp tunnel separate. Never send the real gateway path over plain HTTP, even to test denial.
- These snippets do not alter existing TLS, certificates, the application `location /` or WebSocket locations. Leave the ordinary HTTP redirect in place. The HTTP guard runs before it, so recognized callback paths return 404 without a redirect that could echo the secret in a Location header. A cleartext client has already disclosed whatever it sent to the network before the guard runs. Configure providers with HTTPS directly.

### Check the log sinks before deployment and again after every probe

On EC2, run the following against the standard active log directory and system journal. Expand the same search to every custom sink found in the inventory, including rotated or compressed logs if the probe straddled rotation and all remote collectors. Wait through configured buffering or ingestion delays. Missing access to a sink, an inspection service with unknown capture settings, or an inconclusive probe remains a stop condition. Commands that report a match print no log lines.

```sh
sudo bash -o pipefail <<'SH'
set -eu
pattern='(ce91){16}|a{64}|b{64}|voice-edge-canary|test=voice-edge'
if grep -arlE "$pattern" /var/log/nginx >/dev/null; then
  printf 'Synthetic callback marker found in Nginx files. Stop.\n' >&2
  exit 1
else
  code=$?
  if [ "$code" -ne 1 ]; then exit "$code"; fi
fi
count="$(journalctl -u nginx --since '30 minutes ago' --no-pager | awk -v marker="$pattern" '$0 ~ marker {matches++} END {print matches+0}')"
if [ "$count" -ne 0 ]; then
  printf 'Synthetic callback marker found in the Nginx journal. Stop.\n' >&2
  exit 1
fi
printf 'No markers found in the standard local Nginx sinks checked.\n'
SH
```

## 2. Back up and stage on EC2 — changes server configuration

Copy only the four Nginx files from this directory to a private staging directory in the authorized **administrative** SSH account. Use the known EC2 admin SSH alias, rather than the tunnel-only user. Example from the Mac after setting `CITYHEALTH_EC2_ADMIN` to that alias:

```sh
ssh "${CITYHEALTH_EC2_ADMIN:?Set the authorized EC2 admin SSH alias}" 'umask 077; mkdir -p "$HOME/cityhealth-voice-stage"'
scp docs/pstn-shared-edge/cityhealth-voice-{maps.conf,http.inc,https.inc,proxy.inc} \
  "${CITYHEALTH_EC2_ADMIN}:cityhealth-voice-stage/"
```

On EC2, check that the following CityHealth paths are free before installing. Preserve the backup path for rollback.

```sh
test ! -e /etc/nginx/conf.d/10-cityhealth-voice-maps.conf &&
test ! -e /etc/nginx/cityhealth-voice
```

```sh
sudo install -d -m 0700 /root/cityhealth-voice-backups
cityhealth_backup="/root/cityhealth-voice-backups/cityhealth.conf.$(date -u +%Y%m%dT%H%M%SZ)"
sudo cp -a /etc/nginx/conf.d/cityhealth.conf "$cityhealth_backup"
printf 'Backup: %s\n' "$cityhealth_backup"

sudo install -d -m 0755 /etc/nginx/cityhealth-voice
sudo install -m 0644 "$HOME/cityhealth-voice-stage/cityhealth-voice-maps.conf" /etc/nginx/conf.d/10-cityhealth-voice-maps.conf
sudo install -m 0644 "$HOME"/cityhealth-voice-stage/cityhealth-voice-*.inc /etc/nginx/cityhealth-voice/
sudoedit /etc/nginx/conf.d/cityhealth.conf
```

Add the following line inside the existing HTTP CityHealth server block, before its first server-level `if`, `rewrite` or `return`:

```nginx
include /etc/nginx/cityhealth-voice/cityhealth-voice-http.inc;
```

Add the following line inside the existing HTTPS CityHealth server block, before any server-level rewrite or return:

```nginx
include /etc/nginx/cityhealth-voice/cityhealth-voice-https.inc;
```

Where those two server blocks already declare logging at server scope, replace the competing directives with the included settings for this window. Do not leave explicit logging overrides that capture callback aliases or errors. Stop if route conflicts, default logging, or inherited error handlers cannot be resolved without changes outside CityHealth. Compare the edited file privately to the backup. Keep the current certificate files, redirects for normal requests, `location /` and any WebSocket routing.

```sh
sudo nginx -t >/dev/null 2>&1 && printf 'Staged Nginx configuration passed syntax validation.\n'
```

Repeat the redacted inventory against the staged files before reloading. Confirm the includes landed in the intended blocks, the existing :3000 route and AstroVani routing are intact, and the logging gate passed. This syntax check only parses the staged configuration. If the gate remains unresolved, restore the staged files with the rollback instructions and leave the active configuration running. After a passing review, apply the staged configuration with a graceful reload:

```sh
sudo nginx -t >/dev/null 2>&1 && sudo systemctl reload nginx
sudo systemctl is-active nginx
```

If the host uses a different service manager, use its existing graceful Nginx reload command after successful validation. Leave EC2 application processes running.

## 3. Verify public routing with disposable canaries

On the Mac, from the CityHealth v2 repository root:

```sh
isolated=/private/var/folders/vp/qs61z81d3312_c_wpqcc9lw80000gp/T/cityhealth-whatsapp-acceptance-O2J5wX
node scripts/configure-shared-pstn-edge.js stage "$isolated"
node scripts/configure-shared-pstn-edge.js canary "$isolated"
```

The canary sends only disposable invalid credentials and reports status codes. It checks TLS using system trust, HTTP denial without redirection, incorrect gateway credentials, missing and invalid tool bearers, a browser-marked request, and blocked aliases and sibling paths. Recheck the normal homepage and HTTP redirect against the baseline.

Repeat the malformed-request probe and use the log-sink gate above to check both sets of markers. A clean result supplements the logging audit and does not substitute for it.

If any gate fails, roll back. If all gates pass, verify with the real path credential using HTTPS only. The helper reads it from the owner-only environment file and never prints it. It submits a malformed payload and a deliberately unmatched synthetic event. Neither starts a call. A valid Engine bearer tied to an active call is tested only during separately approved live acceptance.

```sh
node scripts/configure-shared-pstn-edge.js verify "$isolated"
```

## 4. Stage the isolated runtime configuration — changes only Mac port 3002 settings

```sh
node scripts/configure-shared-pstn-edge.js install "$isolated"
```

The installer reruns the HTTPS checks, verifies that delivery and the acceptance windows are off, takes an owner-only backup, and atomically edits three settings. It sets `CITYHEALTH_OUTBOUND_VOICE_PUBLIC_ORIGIN=https://cityhealth.agoraaidemo.in`, derives `CITYHEALTH_OUTBOUND_VOICE_GATEWAY_CALLBACK_URL` from the existing private path credential, and sets `CITYHEALTH_DEV_PSTN_SAME_ORIGIN=true`. The three distinct credentials, database and CORS configuration stay as they were. Keep the printed backup directory for rollback. If using a supervisor, use its established port-3002 reload command. For the existing standalone Node process, use the following from the repository root after confirming port 3002 is idle.

```sh
(
  set -eu
  project="$(pwd -P)"
  test -f "$project/scripts/configure-shared-pstn-edge.js"
  pid="$(lsof -t -nP -iTCP@127.0.0.1:3002 -sTCP:LISTEN)"
  test "$(lsof -a -p "$pid" -d cwd -Fn | sed -n 's/^n//p')" = "$isolated"
  kill -TERM "$pid"
  for i in $(seq 1 30); do
    if ! kill -0 "$pid" 2>/dev/null; then break; fi
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null || lsof -t -nP -iTCP:3002 -sTCP:LISTEN >/dev/null; then
    printf 'Port 3002 is still in use. Stop without starting another process.\n' >&2
    exit 1
  fi
  cd "$isolated"
  umask 077
  nohup node "$project/server.js" </dev/null >>"$isolated/server.log" 2>&1 &
)
curl --fail --silent --show-error --retry 5 --retry-connrefused --output /dev/null http://127.0.0.1:3002/api/ready
node scripts/configure-shared-pstn-edge.js verify "$isolated"
```

Leave ports 3000, 3001, 3003 and 3004, both SSH forwards, and the WhatsApp tunnel running. The callback checks are read-only preflight against the synthetic environment. Keep PSTN, WhatsApp delivery, reminders and scribe disabled. Before any separately approved live call, obtain provider confirmation for outbound use of caller ID ending 5390 and India (+91) termination via the configured trunk.

## 5. Rollback — changes server configuration

On EC2 restore the named backup and remove only the new CityHealth includes. If anyone edited CityHealth in the meantime, use `sudoedit` to remove the two include lines and restore the previous CityHealth logging directives, preserving their other changes. Validate before the graceful reload.

```sh
(
  set -eu
  sudo cp -a "${cityhealth_backup:?Set to the printed backup file}" /etc/nginx/conf.d/cityhealth.conf
  sudo rm /etc/nginx/conf.d/10-cityhealth-voice-maps.conf
  sudo nginx -t >/dev/null 2>&1
  # Omit reload if the staged configuration was never applied.
  sudo systemctl reload nginx
  sudo rm /etc/nginx/cityhealth-voice/cityhealth-voice-{http,https,proxy}.inc
  sudo rmdir /etc/nginx/cityhealth-voice
)
```

If the Mac installer ran, restore its owner-only backup only if there were no intervening `.env` changes. Otherwise restore just the three callback settings from it in a private editor. Reload only port 3002 using the standalone or supervisor procedure above.

```sh
(
  set -eu
  umask 077
  rollback="$(mktemp "$isolated/.voice-edge-rollback.XXXXXX")"
  trap 'rm -f "$rollback"' EXIT
  cp -p "${CITYHEALTH_VOICE_ENV_BACKUP:?Set to the installer backup directory}/.env" "$rollback"
  mv -f "$rollback" "$isolated/.env"
)
```

Verify the original homepage, redirect and port 3002 readiness again. Leave the existing AstroVani vhost, certificates, DNS, SSH tunnel configuration and WhatsApp tunnel in place.

## Local regression

```sh
CITYHEALTH_TEST_NGINX="$(command -v nginx)" npm test
```

The Nginx fixture uses disposable loopback listeners, synthetic credentials and mocked upstreams. It exercises both server configurations, aliases, method checks, route fallthrough, credential stripping and logging. Its TLS-server routing is modeled on a separate loopback HTTP listener. The Mac verifier checks the actual public TLS and host configuration after deployment.
