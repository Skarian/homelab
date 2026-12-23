#!/usr/bin/env bash
set -euo pipefail
for unit in homelab-probe.service homelab-backup.timer; do
  if [[ -f /etc/systemd/system/$unit ]]; then systemctl disable --now "$unit"; fi
done
cd /var/lib
[[ -d homelab-probe ]] || exit 0
while [[ $(systemctl show -p ActiveState --value homelab-backup.service) == activating ]]; do sleep 1; done
if [[ -f homelab-probe/data.sqlite3 ]]; then
  systemctl start homelab-backup.service
fi
mv -T homelab-probe "homelab-probe.retired-$(date +%s)"
