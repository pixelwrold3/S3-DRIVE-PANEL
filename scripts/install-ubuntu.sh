#!/usr/bin/env bash
set -euo pipefail

# Ubuntu 24.04 Setup Script for rclone Automated Backup Panel
# Run from the project root: sudo bash scripts/install-ubuntu.sh

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SERVICE_NAME="rclone-backup-panel"
DIR_OWNER="$(stat -c '%U' "$APP_DIR" 2>/dev/null || whoami)"
SERVICE_USER="${SERVICE_USER:-$DIR_OWNER}"

echo "=== rclone Backup Panel — Ubuntu 24.04 Installer ==="
echo "App Directory : $APP_DIR"
echo "Run As User   : $SERVICE_USER"

if [[ $EUID -ne 0 ]]; then
  echo "Please run with sudo: sudo bash scripts/install-ubuntu.sh"
  exit 1
fi

apt-get update -y
apt-get install -y curl python3 unzip git openssl ca-certificates

# Install official latest rclone only if missing (avoid overwriting with older apt rclone)
if ! command -v rclone >/dev/null 2>&1; then
  echo "Installing official latest rclone..."
  curl -fsSL https://rclone.org/install.sh | bash
fi

# Install Node.js 20 LTS if missing or < 18
NEED_NODE=0
if ! command -v node >/dev/null 2>&1; then
  NEED_NODE=1
else
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "$NODE_MAJOR" -lt 18 ]]; then
    NEED_NODE=1
  fi
fi

if [[ "$NEED_NODE" -eq 1 ]]; then
  echo "Installing Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

echo "Node version  : $(node -v)"
echo "Python version: $(python3 --version)"
echo "rclone version: $(rclone version | head -n 1)"

cd "$APP_DIR"
if [[ "$SERVICE_USER" == "root" ]]; then
  npm install --omit=dev
else
  sudo -u "$SERVICE_USER" npm install --omit=dev
fi

if [[ ! -f "$APP_DIR/.env" ]]; then
  SECRET="$(openssl rand -hex 32)"
  RCLONE_CONF_VAL=""
  if [[ "$SERVICE_USER" == "root" && -f "/root/.config/rclone/rclone.conf" ]]; then
    RCLONE_CONF_VAL="/root/.config/rclone/rclone.conf"
  elif [[ -f "/home/$SERVICE_USER/.config/rclone/rclone.conf" ]]; then
    RCLONE_CONF_VAL="/home/$SERVICE_USER/.config/rclone/rclone.conf"
  fi

  cat > "$APP_DIR/.env" <<EOF
PORT=3080
HOST=0.0.0.0
NODE_ENV=production
SESSION_SECRET=$SECRET
SESSION_TTL_HOURS=24
ADMIN_USERNAME=admin
ADMIN_PASSWORD=BackupAdmin@2026
DATA_DIR=$APP_DIR/data
TEMP_DIR=/tmp/rclone-backup-panel
RCLONE_BIN=rclone
RCLONE_CONFIG=$RCLONE_CONF_VAL
RCLONE_DRIVE_CHUNK_SIZE=128M
RCLONE_TPS_LIMIT=2
RCLONE_TPS_BURST=2
RCLONE_RETRIES=5
RCLONE_RETRIES_SLEEP=30s
RCLONE_PART_COOLDOWN_SEC=8
RCLONE_EXTRA_ARGS=
PYTHON_BIN=python3
TZ=Asia/Kolkata
EOF
  chown "$SERVICE_USER:$SERVICE_USER" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  echo "Created .env with a generated SESSION_SECRET."
  echo "Default login: admin / BackupAdmin@2026 (change this immediately in Settings!)"
fi

mkdir -p "$APP_DIR/data" /tmp/rclone-backup-panel
chown -R "$SERVICE_USER:$SERVICE_USER" "$APP_DIR/data" /tmp/rclone-backup-panel

NODE_BIN="$(command -v node)"
cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<EOF
[Unit]
Description=rclone Automated Backup Web Panel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=$NODE_BIN $APP_DIR/src/server.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "$SERVICE_NAME"

echo ""
echo "=== Installation Complete ==="
echo "Service status : systemctl status $SERVICE_NAME"
echo "Web Panel URL  : http://$(hostname -I | awk '{print $1}'):3080/login"
echo "Login Username : admin (or value in .env)"
echo ""
echo "Reminder: Configure Google Drive or S3 in Linux first via:"
echo "  rclone config"
