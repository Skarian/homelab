#!/bin/sh
set -eu
. /opt/enroll/authorize.sh
case "$answer" in
  *'filter.DEVNAME = "__OS_DISK__"'*) ;;
  *) echo 'Missing disk placeholder' >&2; exit 1;;
esac
echo "Installing onto confirmed disk: /dev/$disk" >&2
printf '%s\n' "$answer" | sed "s|^filter.DEVNAME = \"__OS_DISK__\"$|filter.DEVNAME = \"/dev/$disk\"|"
