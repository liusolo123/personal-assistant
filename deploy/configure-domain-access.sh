#!/usr/bin/env bash
# Configure OpenCode Go and the HTTPS login without echoing either secret.
set -euo pipefail
umask 077

if [[ $EUID != 0 || ! -t 0 ]]; then
  printf 'Run as root from an interactive terminal.\n' >&2
  exit 1
fi

read -rs -p 'New OpenCode Go API key: ' key
printf '\n' >&2
read -rs -p 'New web login password (at least 20 characters): ' password
printf '\n' >&2
read -rs -p 'Confirm web login password: ' confirmation
printf '\n' >&2
if [[ -z $key || ${#password} -lt 20 || $password != "$confirmation" ]]; then
  printf 'Missing API key, short password, or confirmation mismatch. Nothing changed.\n' >&2
  exit 1
fi

web_dir=/etc/nginx/personal-assistant
install -d -m 0750 -o root -g www-data "$web_dir"

web_tmp=$(mktemp "$web_dir/htpasswd.XXXXXXXX")
trap 'rm -- "$web_tmp" 2>/dev/null || true' EXIT
hash=$(printf '%s\n' "$password" | openssl passwd -6 -stdin)
printf 'assistant:%s\n' "$hash" > "$web_tmp"
chown root:www-data "$web_tmp"
chmod 0640 "$web_tmp"

printf '%s' "$key" | /usr/sbin/runuser -u personal-assistant -- bash -ec '
  umask 077
  cd /var/lib/personal-assistant/pi
  auth_tmp=$(mktemp auth.XXXXXXXX)
  trap '\''rm -- "$auth_tmp" 2>/dev/null || true'\'' EXIT
  /opt/personal-assistant/node/bin/node --input-type=module -e '\''
    import { readFileSync } from "node:fs";
    const key = readFileSync(0, "utf8");
    process.stdout.write(JSON.stringify({ "opencode-go": { type: "api_key", key } }) + "\n");
  '\'' > "$auth_tmp"
  mv -T "$auth_tmp" auth.json
'
unset key password confirmation hash
mv -T "$web_tmp" "$web_dir/htpasswd"
printf 'Credentials installed. Nginx configuration is unchanged.\n'
