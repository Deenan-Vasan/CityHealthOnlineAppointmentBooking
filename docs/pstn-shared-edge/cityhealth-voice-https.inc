# Inside the CityHealth HTTPS server, before any server-level rewrite.
access_log off;
error_log /dev/null crit;
rewrite_log off;
log_subrequest off;
if ($cityhealth_voice_reject) { return 404; }

location ^~ /pstn/ {
    if ($cityhealth_voice_route != gateway) { return 404; }
    include /etc/nginx/cityhealth-voice/cityhealth-voice-proxy.inc;
    proxy_pass http://127.0.0.1:13003;
}
location = /webhooks/outbound-voice/details {
    if ($cityhealth_voice_route != details) { return 404; }
    include /etc/nginx/cityhealth-voice/cityhealth-voice-proxy.inc;
    proxy_set_header Authorization $http_authorization;
    proxy_pass http://127.0.0.1:13004;
}
location = /webhooks/outbound-voice/outcome {
    if ($cityhealth_voice_route != outcome) { return 404; }
    include /etc/nginx/cityhealth-voice/cityhealth-voice-proxy.inc;
    proxy_set_header Authorization $http_authorization;
    proxy_pass http://127.0.0.1:13004;
}
