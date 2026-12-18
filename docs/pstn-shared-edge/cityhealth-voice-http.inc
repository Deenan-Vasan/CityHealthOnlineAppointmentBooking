# Inside the CityHealth HTTP server, before any server-level redirect or rewrite.
access_log off;
error_log /dev/null crit;
rewrite_log off;
log_subrequest off;
if ($cityhealth_voice_namespace) { return 404; }
