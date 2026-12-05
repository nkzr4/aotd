#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DAEMON_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SERVICE_DIR="${HOME}/.config/systemd/user"
SERVICE_FILE="${SERVICE_DIR}/aotd-allowlist-daemon.service"

if [ ! -f "${DAEMON_DIR}/.env" ]; then
  echo "Erro: crie ${DAEMON_DIR}/.env a partir de .env.example antes de instalar o serviço." >&2
  exit 1
fi

NPM_BIN="$(command -v npm)"
NODE_DIR="$(dirname "$(command -v node)")"

mkdir -p "${SERVICE_DIR}"

cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=Album of the Day Spotify Allowlist Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${DAEMON_DIR}
Environment=PATH=${NODE_DIR}:/usr/local/bin:/usr/bin:/bin
ExecStart=${NPM_BIN} start
KillSignal=SIGTERM
TimeoutStopSec=15
Restart=on-failure
RestartSec=15

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now aotd-allowlist-daemon.service

echo "Serviço instalado e iniciado: ${SERVICE_FILE}"
echo "Acompanhe os logs com: journalctl --user -u aotd-allowlist-daemon.service -f"
