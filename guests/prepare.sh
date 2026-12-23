#!/usr/bin/env bash
set -euo pipefail
native=/etc/homelab-native
if [[ -e $native ]]; then
  grep -Fxq -- "${2:-}" "$native" || { echo 'Retire the native application before replacing this VM' >&2; exit 1; }
elif [[ -n ${2:-} ]]; then
  [[ ! -e /opt/homelab/compose.yml ]] && ! command -v docker ||
    { echo 'Use a fresh VM for a native application' >&2; exit 1; }
  echo "$2" > "$native"
fi
udevadm settle
cloud-init single --name growpart --frequency always
cloud-init single --name resizefs --frequency always
(( $1 > 0 )) || exit 0
disk=/dev/disk/by-id/virtio-homelab-data
[[ -b $disk && $(lsblk -nro TYPE "$disk") == disk ]] || { echo "Expected a dedicated disk at $disk" >&2; exit 1; }
size=$(blockdev --getsize64 "$disk")
(( size == $1 * 1024**3 )) || { echo "/srv disk is $size bytes, expected $1 GiB" >&2; exit 1; }
verify_mount() {
  expected=$(lsblk -dnro MAJ:MIN "$disk")
  actual=$(findmnt -nro MAJ:MIN -M /srv)
  [[ -n $expected && $actual == "$expected" ]] ||
    { echo "/srv mounted on $actual, expected $expected" >&2; exit 1; }
  resize2fs "$disk"
}
if mountpoint -q /srv; then
  verify_mount
  exit
fi
mkdir -p /srv
[[ -z $(find /srv -mindepth 1 -print -quit) ]] || { echo 'Refusing to hide existing /srv data' >&2; exit 1; }
if ! grep -qE '^[^#[:space:]]+[[:space:]]+/srv[[:space:]]' /etc/fstab; then
  if [[ $(lsblk -dnro FSTYPE,LABEL "$disk") != "ext4 homelab-data" ]]; then
    cmp -s -n "$size" "$disk" /dev/zero || { echo 'Refusing to format nonblank disk' >&2; exit 1; }
    mkfs.ext4 -q -L homelab-data "$disk"
  fi
  uuid=$(blkid -s UUID -o value "$disk")
  echo "UUID=$uuid /srv ext4 defaults 0 2" >> /etc/fstab
  systemctl daemon-reload
fi
mount /srv
verify_mount
