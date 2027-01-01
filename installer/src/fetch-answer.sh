#!/bin/sh
set -eu
. /opt/enroll/authorize.sh
case "$answer" in
  *'filter.DEVNAME = "__OS_DISK__"'*) ;;
  *) echo 'Missing disk placeholder' >&2; exit 1;;
esac
nonce=$(printf '%s\n' "$answer" | sed -n 's|^url = ".*/first-boot/\([0-9a-f]\{64\}\)"$|\1|p')
if [ -n "$nonce" ]; then watch_install "$nonce" </dev/null >/dev/null 2>&1 3>&- & fi
unset grant nonce
echo "Installing onto confirmed disk: /dev/$disk" >&2
printf '%s\n' "$answer" | sed "s|^filter.DEVNAME = \"__OS_DISK__\"$|filter.DEVNAME = \"/dev/$disk\"|"
