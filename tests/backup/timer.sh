#!/usr/bin/env bash
set -euo pipefail
unit=homelab-vm-backup
systemctl is-enabled "$unit.timer"
drop=/run/systemd/system/$unit.timer.d
mkdir -p "$drop"
trap 'rm -f "$drop/fixture.conf"; systemctl daemon-reload; systemctl restart "$unit.timer"' EXIT
printf '[Timer]\nOnCalendar=\nOnActiveSec=1s\nPersistent=no\nRandomizedDelaySec=0\nAccuracySec=1s\n' > "$drop/fixture.conf"
last=$(systemctl show "$unit.service" -p ExecMainStartTimestampMonotonic --value)
systemctl daemon-reload
systemctl restart "$unit.timer"
until [[ $(systemctl show "$unit.service" -p ExecMainStartTimestampMonotonic --value) != "$last" ]]; do
  if systemctl is-failed --quiet "$unit.timer"; then exit 1; fi
  sleep 1
done
while [[ $(systemctl show "$unit.service" -p ActiveState --value) == activating ]]; do sleep 3; done
journalctl -u "$unit.service" -o cat -n 45
test "$(systemctl show "$unit.service" -p Result --value)" = success
