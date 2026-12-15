#!/bin/sh
# Installer-only wrapper: resolve the Worker's disk placeholder before any writes.
set -eu
answer=$(/usr/bin/proxmox-fetch-answer.real "$@")
case "$answer" in
  *'filter.DEVNAME = "__OS_DISK__"'*) ;;
  *) printf '%s\n' "$answer"; exit 0;; # Preserve other fetcher commands (e.g. vlan-id).
esac

candidates=$(for device in /sys/block/*; do
  name=${device##*/}
  case $name in loop*|ram*|sr*|dm-*|md*|fd*|zram*) continue;; esac
  [ "$(cat "$device/removable")$(cat "$device/ro")" = 00 ] || continue
  properties=$(udevadm info -q property "$device")
  printf '%s\n' "$properties" | grep -qE '^(ID_BUS=usb|ID_PATH=.*usb.*|ID_FS_TYPE=iso9660|ID_FS_LABEL=homelab-data|ID_CDROM=1)$' && continue
  printf '%s %s\n' "$(cat "$device/size")" "$name"
done)
disk=$(printf '%s\n' "$candidates" | LC_ALL=C sort -k1,1n -k2,2 | sed -n '1s/^[0-9]* //p')
[ -n "$disk" ] || { echo 'No writable internal disk found' >&2; exit 1; }
echo "Installing onto the smallest internal disk: /dev/$disk" >&2
printf '%s\n' "$answer" | sed "s|^filter.DEVNAME = \"__OS_DISK__\"$|filter.DEVNAME = \"/dev/$disk\"|"
