#!/bin/bash
set -uo pipefail

log=/tmp/auto_installer.log
name=$(cat /run/server-name)

proxmox-auto-installer.original <&0 >/dev/null 2>&1 &
installer=$!

printf '\e[H\e[2J'
while kill -0 "$installer" 2>/dev/null; do
  percent=$(grep -o 'progress *[0-9]*' "$log" 2>/dev/null | tail -n 1 | grep -o '[0-9]*$')
  printf '\rInstalling Proxmox on %s   %s%%' "$name" "${percent:-0}"
  sleep 1
done
echo

umount /cdrom/proxmox-first-boot
wait "$installer" && exit
printf '\nProxmox could not be installed:\n\n'
tail -n 20 "$log"
exit 1
