# Inventory selected nginx -T directives. No raw locations, log formats,
# credentials, upstream URLs, or header values are emitted.
function sink(value) {
    if (value == "off") return "off"
    if (value == "/dev/null") return "discard"
    if (value == "stderr") return "stderr"
    if (value ~ /^syslog:/) return "syslog"
    if (value ~ /^memory:/) return "memory"
    return "file/variable"
}
function emit(name, detail) {
    printf "%s:%d %s%s\n", file, line, name, (detail == "" ? "" : " [" detail "]")
}
/^# configuration file / {
    file = $4
    sub(/:$/, "", file)
    if (file !~ /^\/[a-zA-Z0-9_.\/-]+$/) file = "(path withheld)"
    line = 0
    next
}
{ line++ }
/^[[:space:]]*(#|$)/ { next }
{
    directive = $1
    value = $2
    sub(/;$/, "", value)
    if (directive == "listen") {
        address = value ~ /^([0-9]+|([0-9.]+|\*):[0-9]+|\[[a-fA-F0-9:]+\]:[0-9]+)$/ ? value : "other socket"
        emit(directive, address ($0 ~ /[[:space:]]default_server([[:space:];]|$)/ ? ", explicit default" : "") ($0 ~ /[[:space:]]ssl([[:space:];]|$)/ ? ", TLS" : ""))
    } else if (directive == "server_name") {
        role = "other"
        if ($0 ~ /(^|[[:space:]])cityhealth\.agoraaidemo\.in([[:space:];]|$)/) role = "CityHealth"
        if ($0 ~ /(^|[[:space:]])astrovani(ai)?\.agoraaidemo\.in([[:space:];]|$)/) role = "AstroVani"
        emit(directive, role)
    } else if (directive == "access_log" || directive == "error_log") {
        level = $3
        sub(/;$/, "", level)
        emit(directive, sink(value) (directive == "error_log" && level ~ /^(debug|info|notice|warn|error|crit|alert|emerg)$/ ? ", " level : ""))
    } else if (directive == "proxy_pass") {
        upstream = "other upstream"
        if (value ~ /^https?:\/\/(127\.0\.0\.1|localhost):3000\/?$/) upstream = "EC2 loopback app :3000"
        if (value ~ /^http:\/\/127\.0\.0\.1:1300[34]$/) upstream = "voice loopback forward"
        emit(directive, upstream)
    } else if (directive ~ /^(http|stream|events|server|location|include|map|log_format|open_log_file_cache|debug_connection|rewrite_log|log_subrequest|load_module|proxy_set_header|proxy_pass_request_headers|proxy_intercept_errors|proxy_store|mirror|mirror_request_body|error_page|rewrite|return|auth_request|ssl_certificate|ssl_certificate_key)$/ ||
               directive ~ /^(modsecurity|app_protect|opentelemetry|otel_|lua|js_|datadog|access_by_lua|log_by_lua|syslog)/) {
        emit(directive, "")
    }
    if ($0 ~ /\$(request|uri|document_uri|args|arg_[[:alnum:]_]+|is_args|http_[[:alnum:]_]+|cookie_[[:alnum:]_]+|request_body|sent_http_[[:alnum:]_]+|upstream_http_[[:alnum:]_]+)([^[:alnum:]_]|$)/)
        emit("request-derived variable present", "inspect its use privately")
}
