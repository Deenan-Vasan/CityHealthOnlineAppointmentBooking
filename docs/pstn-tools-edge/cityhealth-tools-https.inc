# Within the named CityHealth HTTPS server, before its other server rewrites.
# Reject the entire gateway namespace. No upstream to EC2 port 13003.
if ($cityhealth_voice_reject) { return 404; }
if ($cityhealth_voice_route = gateway) { return 404; }

location = /webhooks/outbound-voice/details {
    if ($cityhealth_voice_route != details) { return 404; }
    access_log off;
    include /etc/nginx/cityhealth-tools-edge/cityhealth-voice-proxy.inc;
    proxy_set_header Authorization $http_authorization;
    proxy_pass http://127.0.0.1:13004;
}
location = /webhooks/outbound-voice/outcome {
    if ($cityhealth_voice_route != outcome) { return 404; }
    access_log off;
    include /etc/nginx/cityhealth-tools-edge/cityhealth-voice-proxy.inc;
    proxy_set_header Authorization $http_authorization;
    proxy_pass http://127.0.0.1:13004;
}
