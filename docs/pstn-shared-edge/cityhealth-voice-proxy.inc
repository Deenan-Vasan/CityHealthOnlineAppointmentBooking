if ($request_method != POST) { return 405; }
if ($cityhealth_voice_browser) { return 403; }

client_max_body_size 12k;
client_body_buffer_size 16k;
client_body_in_file_only off;
client_body_timeout 5s;
proxy_pass_request_headers off;
proxy_http_version 1.1;
proxy_set_header Host 127.0.0.1;
proxy_set_header Connection "";
proxy_set_header Content-Type $http_content_type;
proxy_set_header Content-Encoding $http_content_encoding;
proxy_request_buffering on;
proxy_buffering off;
proxy_cache off;
proxy_store off;
proxy_next_upstream off;
proxy_intercept_errors off;
proxy_ignore_headers X-Accel-Redirect X-Accel-Buffering;
proxy_connect_timeout 1s;
proxy_send_timeout 5s;
proxy_read_timeout 5s;

proxy_hide_header Set-Cookie;
proxy_hide_header Access-Control-Allow-Origin;
proxy_hide_header Access-Control-Allow-Credentials;
proxy_hide_header Cache-Control;
add_header Cache-Control no-store always;
add_header Referrer-Policy no-referrer always;
add_header Content-Security-Policy "default-src 'none'; sandbox" always;
add_header X-Content-Type-Options nosniff always;
