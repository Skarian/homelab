#!/bin/sh
set -eu
trap 'echo failed >/dev/ttyS0' EXIT
console=/dev/$(cat /sys/class/tty/tty0/active)
exec 3<>"$console"
settings=$(stty -g <&3)
trap 'stty "$settings" <&3; echo failed >/dev/ttyS0' EXIT
stty -echo icanon <&3
printf '\nInstaller code (Enter to cancel): ' >&3
echo prompt >/dev/ttyS0
IFS= read -r code <&3
stty "$settings" <&3
trap - EXIT
printf '\n' >&3
if [ -z "$code" ]; then
  echo cancelled >/dev/ttyS0
  exit 1
fi
[ "$code" = 123456 ] || { echo failed >/dev/ttyS0; exit 1; }
unset code
echo accepted >/dev/ttyS0
