exec 4>/dev/ttyS0
report() {
  printf '%s\n' "$1" >&3
  printf 'iso-test:%s\n' "$1" >&4
  if [ "$1" = Cancelled ]; then cancelled=yes; fi
}
trap 'result=$?; stty "$settings" <&3; rm -f "$reply"
  if [ "$result" != 0 ] && [ -z "${cancelled:-}" ]; then echo iso-test:failed >&4; fi' EXIT
