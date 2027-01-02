#!/bin/bash
set -euo pipefail

install_updates() {
  export DEBIAN_FRONTEND=noninteractive
  dpkg --configure -a --force-confdef --force-confold &&
    apt-get update &&
    apt-get full-upgrade --yes --option DPkg::Lock::Timeout=600 \
      --option Dpkg::Options::=--force-confdef --option Dpkg::Options::=--force-confold
}

update_backup_vm() {
  local result
  result=$(qm guest exec "$1" --timeout 3600 -- bash -c "$(declare -f install_updates)
    apt-mark hold qemu-guest-agent && install_updates
    status=\$?
    apt-mark unhold qemu-guest-agent
    exit \$status")
  grep -Eq '"exitcode" *: *0\b' <<<"$result" || { echo "$result"; return 1; }
}

proxmox-boot-tool kernel pin "$(uname -r)"

backup_vm=$(qm list | awk '$2 == "backup" && $3 == "running" {print $1}')
if [ -n "$backup_vm" ]; then
  echo "Updating the backup VM"
  update_backup_vm "$backup_vm"
fi

install_updates

newest=$(ls -v /boot/vmlinuz-*-pve | tail -n 1)
proxmox-boot-tool kernel pin "${newest#/boot/vmlinuz-}" --next-boot
