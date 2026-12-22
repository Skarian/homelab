#!/usr/bin/env bash
set -euo pipefail
cloud-init single --name growpart --frequency always
cloud-init single --name resizefs --frequency always
(( $1 > 0 )) || exit 0
disk=/dev/disk/by-id/virtio-homelab-data
udevadm settle
[[ -b $disk && $(lsblk -nro TYPE "$disk") == disk ]] || { echo "Expected a dedicated disk at $disk" >&2; exit 1; }
verify_mount() {
  expected=$(lsblk -dnro MAJ:MIN "$disk")
  actual=$(findmnt -nro MAJ:MIN -M /srv)
  [[ -n $expected && $actual == "$expected" ]] ||
    { echo "/srv mounted on $actual, expected $expected" >&2; exit 1; }
  (( $(blockdev --getsize64 "$disk") == $1 * 1024**3 ))
  resize2fs "$disk"
}
if mountpoint -q /srv; then
  verify_mount "$1"
  exit
fi
mkdir -p /srv
[[ -z $(find /srv -mindepth 1 -print -quit) ]] || { echo 'Refusing to hide existing /srv data' >&2; exit 1; }
if ! grep -qE '^[^#[:space:]]+[[:space:]]+/srv[[:space:]]' /etc/fstab; then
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
verify_mount "$1"
