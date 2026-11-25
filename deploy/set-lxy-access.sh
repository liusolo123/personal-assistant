#!/usr/bin/env bash
# Stops or starts lxy without changing its data or the primary assistant.
set -euo pipefail
if [[ $EUID != 0 || ! ${1-} =~ ^(enable|disable)$ ]]; then
  printf 'Run as root: bash %s enable|disable\n' "$0" >&2
  exit 1
fi
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
change_access() {
  /usr/sbin/runuser -u assistant-web -- /opt/personal-assistant/node/bin/node \
    deploy/shared-web-account.ts "$1" /var/lib/assistant-web/auth.db lxy
}
if [[ $1 == disable ]]; then
  change_access disable
  systemctl disable --now personal-assistant-lxy.service
else
  systemctl enable --now personal-assistant-lxy.service
  change_access enable
fi
