#!/usr/bin/env bash
set -euo pipefail
# A missing --auth-key would allow anonymous access. The repeatable flag
# accepts one quoted CSV field via the environment, out of process arguments.
[[ $RCLONE_AUTH_KEY =~ ^\"homelab,[a-f0-9]{64}\"$ ]]
[[ $STORE =~ ^gdrive:homelab-vm-[a-z0-9]{26}$ && -s $RCLONE_CONFIG ]]
machine=$(< /etc/machine-id)
[[ $machine =~ ^[0-9a-f]{32}$ ]]
[[ $(/usr/local/bin/homelab-rclone cat "$STORE/writer") == "$machine" ]] ||
  { echo "Cannot confirm this VM still owns the backup store" >&2; exit 1; }
exec /usr/local/bin/homelab-rclone serve s3 "$STORE" --addr 127.0.0.1:9443 \
  --cert /etc/homelab-bridge/s3.pem --key /etc/homelab-bridge/s3.key --vfs-cache-mode off
