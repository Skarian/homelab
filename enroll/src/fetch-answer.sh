#!/bin/sh
set -eu
disk=$(/usr/bin/select-disk)
[ -n "$disk" ] || { echo 'No writable internal disk found' >&2; exit 1; }
if [ -f /opt/enroll/authorize.sh ]; then
  . /opt/enroll/authorize.sh
else
  answer=$(/usr/bin/proxmox-fetch-answer.real "$@")
fi
case "$answer" in
  *'filter.DEVNAME = "__OS_DISK__"'*) ;;
  *) echo 'Missing disk placeholder' >&2; exit 1;;
esac
echo "Installing onto the smallest internal disk: /dev/$disk" >&2
printf '%s\n' "$answer" | sed "s|^filter.DEVNAME = \"__OS_DISK__\"$|filter.DEVNAME = \"/dev/$disk\"|"
