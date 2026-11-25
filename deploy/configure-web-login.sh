#!/usr/bin/env bash
# Set or rotate only the web password. The terminal never echoes the input.
set -euo pipefail
umask 077

if [[ $EUID != 0 || ! -t 0 ]]; then
  printf 'Run as root from an interactive terminal.\n' >&2
  exit 1
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
IFS= read -rs -p 'Web password for assistant (9+ characters, including a letter and a digit): ' password
printf '\n' >&2
IFS= read -rs -p 'Confirm web password: ' confirmation
printf '\n' >&2
if [[ $password != "$confirmation" ]]; then
  printf 'Passwords do not match. Nothing changed.\n' >&2
  exit 1
fi

printf '%s' "$password" | /usr/sbin/runuser -u personal-assistant -- \
  /opt/personal-assistant/node/bin/node deploy/configure-web-login.ts /var/lib/personal-assistant/web-auth.db
unset password confirmation
