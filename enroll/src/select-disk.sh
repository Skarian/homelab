#!/bin/sh
set -eu
candidates=$(for device in /sys/block/*; do
  name=${device##*/}
  case $name in loop*|ram*|sr*|dm-*|md*|fd*|zram*) continue;; esac
  [ "$(cat "$device/removable")$(cat "$device/ro")" = 00 ] || continue
  properties=$(udevadm info -q property "$device")
  printf '%s\n' "$properties" | grep -qE '^(ID_BUS=usb|ID_PATH=.*usb.*|ID_FS_TYPE=iso9660|ID_FS_LABEL=homelab-data|ID_CDROM=1)$' && continue
  printf '%s %s\n' "$(cat "$device/size")" "$name"
done)
printf '%s\n' "$candidates" | LC_ALL=C sort -k1,1n -k2,2 | sed -n '1s/^[0-9]* //p'
