#!/usr/bin/env bash
# Exercise a retired server's startup check using the fixture's local alias only.
set -euo pipefail
[[ $(hostname -s) == backup && $(systemd-detect-virt) =~ ^(qemu|kvm)$ ]]
cd /var/lib/homelab-bridge
grep -Fxq 'type = alias' rclone.conf
grep -Fxq 'remote = /var/lib/homelab-bridge/objects' rclone.conf
markers=(objects/homelab-vm-*/writer)
[[ ${#markers[@]} == 1 && $(<"${markers[0]}") == "$(< /etc/machine-id)" ]]
systemctl stop homelab-bridge
printf '%032d' 0 > "${markers[0]}"
if systemctl start homelab-bridge; then
  # A simple service can report started before the process exits.
  for retry in {1..20}; do
    [[ $(systemctl show -p ExecMainStatus --value homelab-bridge) == 1 ]] && break
    sleep 1
  done
fi
[[ $(systemctl show -p ExecMainStatus --value homelab-bridge) == 1 ]]
journalctl -u homelab-bridge -b -n 20 --no-pager | grep -F 'Cannot confirm this VM still owns the backup store'
systemctl stop homelab-bridge
cat /etc/machine-id > "${markers[0]}"
systemctl start homelab-bridge
echo "A retired backup VM could not open the bridge"
