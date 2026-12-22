#!/usr/bin/env bash
# Only the explicitly declared second disk in a fresh Debian guest.
set -euo pipefail
disk=/dev/disk/by-id/virtio-homelab-data
udevadm settle
[[ -b $disk && $(lsblk -nro TYPE "$disk") == disk ]]
if mountpoint -q /srv; then
  [[ $(findmnt -n -o MAJ:MIN -M /srv) == "$(lsblk -dnro MAJ:MIN "$disk")" ]]
  exit
fi
mkdir -p /srv
[[ -z $(find /srv -mindepth 1 -print -quit) ]] || { echo 'Refusing to hide existing /srv data' >&2; exit 1; }
if ! grep -qE '^[^#[:space:]]+[[:space:]]+/srv[[:space:]]' /etc/fstab; then
  # A retry after formatting may already have the filesystem.
  if [[ $(lsblk -dnro FSTYPE,LABEL "$disk") != "ext4 homelab-data" ]]; then
    size=$(blockdev --getsize64 "$disk")
    (( size > 0 ))
    cmp -s -n "$size" "$disk" /dev/zero || { echo 'Refusing to format nonblank disk' >&2; exit 1; }
    mkfs.ext4 -q -L homelab-data "$disk"
  fi
  uuid=$(blkid -s UUID -o value "$disk")
  echo "UUID=$uuid /srv ext4 defaults 0 2" >> /etc/fstab
  systemctl daemon-reload
fi
mount /srv
[[ $(findmnt -n -o MAJ:MIN -M /srv) == "$(lsblk -dnro MAJ:MIN "$disk")" ]]
