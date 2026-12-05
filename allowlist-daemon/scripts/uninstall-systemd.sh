#!/usr/bin/env bash
set -euo pipefail

SERVICE_FILE="${HOME}/.config/systemd/user/aotd-allowlist-daemon.service"

systemctl --user disable --now aotd-allowlist-daemon.service 2>/dev/null || true
rm -f "${SERVICE_FILE}"
systemctl --user daemon-reload

echo "Serviço aotd-allowlist-daemon.service removido."
