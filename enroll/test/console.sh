#!/bin/sh
set -eu
exec 4>/dev/ttyS0
trap 'echo iso-test:failed >&4' EXIT
echo iso-test:starting >&4
console=/dev/$(cat /sys/class/tty/tty0/active)
exec 3<>"$console"
settings=$(stty -g <&3)
trap 'stty "$settings" <&3; echo iso-test:failed >&4' EXIT
stty -echo icanon <&3
printf '\nInstaller code (Enter to cancel): ' >&3
echo iso-test:prompt >&4
IFS= read -r code <&3
stty "$settings" <&3
trap - EXIT
printf '\n' >&3
if [ -z "$code" ]; then
  echo iso-test:cancelled >&4
  exit 1
fi
[ "$code" = 123456 ] || { echo iso-test:failed >&4; exit 1; }
unset code
echo iso-test:accepted >&4
exec 3>&- 4>&-
