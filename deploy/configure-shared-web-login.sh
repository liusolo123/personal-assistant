#!/usr/bin/env bash
# Rotates the selected account's password without echoing or passing it in arguments.
set -euo pipefail
if [[ $EUID != 0 || ! -t 0 || ! ${1-} =~ ^(assistant|lxy)$ ]]; then
  printf 'Run as root in a terminal: bash %s assistant|lxy\n' "$0" >&2
  exit 1
fi
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
IFS= read -rs -p "New web password for $1: " password
printf '\n' >&2
IFS= read -rs -p 'Confirm password: ' confirmation
printf '\n' >&2
if [[ $password != "$confirmation" ]]; then
  printf 'Passwords do not match. Nothing changed.\n' >&2
  exit 1
fi
printf '%s' "$password" | /usr/sbin/runuser -u assistant-web -- \
  /opt/personal-assistant/node/bin/node deploy/shared-web-account.ts set-password /var/lib/assistant-web/auth.db "$1"
unset password confirmation
printf 'Password updated; previous logins for %s were revoked.\n' "$1"
