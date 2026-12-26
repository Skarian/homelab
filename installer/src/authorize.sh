client=/opt/enroll
url=$(cat "$client/url")
exec 3<>"/dev/$(cat /sys/class/tty/tty0/active)"
settings=$(stty -g <&3)
umask 077
reply=$(mktemp /run/install.XXXXXX)
trap 'stty "$settings" <&3; rm -f "$reply"' EXIT
report() { printf '%s\n' "$1" >&3; }
json() { LD_LIBRARY_PATH="$client/lib" "$client/jq" "$@"; }
interfaces=$(cat /sys/class/net/*/address | json -Rn '{network_interfaces: [inputs | {mac: .}]}')
request() {
  printf 'Authorization: Bearer %s\n' "${2:-}" |
    LD_LIBRARY_PATH="$client/lib" "$client/curl" -qsS --proto '=https' --cacert /etc/ssl/certs/ca-certificates.crt -H @- \
      -H 'Content-Type: application/json' --data "$interfaces" -o "$reply" -w '%{http_code}' "$url/$1"
}
identity() {
  udevadm info -q property "/sys/block/$disk" | grep -E '^(ID_MODEL|ID_SERIAL|ID_WWN|ID_PATH)=' | LC_ALL=C sort
  printf '/dev/%s (%s MiB)\n' "$disk" "$(( $(cat "/sys/block/$disk/size") / 2048 ))"
}
previous=''
while :; do
  status=$(request ready) || status=000
  case "$status" in
    200) break;;
    409) message='No eligible install for this machine. Check inventory and network cards. Retrying.';;
    503) message='Waiting for enrollment authorization';;
    000) message='Waiting for enrollment service';;
    429) report 'Reopen enrollment to reset attempts, then reboot from USB'; exit 1;;
    *) report 'Enrollment unavailable. Check the Worker.'; exit 1;;
  esac
  [ "$previous" = "$message" ] || report "$message"
  previous=$message
  sleep 5
done
blank= selection=
if [ "$(cat "$reply")" = ready ]; then
  report 'Checking internal disks for a completely blank install target'
  blank=$(/usr/bin/select-disk) || blank=
  [ -n "$blank" ] || { report 'No blank internal disk. Existing data preserved.'; exit 1; }
fi
while :; do
  stty -echo icanon <&3
  report 'Installer code (Enter to cancel)'
  IFS= read -r code <&3 || { report 'Console input closed'; exit 1; }
  stty "$settings" <&3
  case "$code" in
    '') report 'Cancelled'; exit 1;;
    [0-9][0-9][0-9][0-9][0-9][0-9]) ;;
    *) report 'Enter six digits'; continue;;
  esac
  status=$(request authorize "$code") || status=000
  unset code
  case "$status" in
    200) ;;
    401) report 'Invalid or used code'; continue;;
    424) report 'GitHub dispatch unavailable. No erase authorized. Fix access and enter a fresh code.'; continue;;
    503) report 'Enrollment unavailable. Check enrollment status before retrying.'; exit 1;;
    429) report 'Reopen enrollment to reset attempts, then reboot from USB'; exit 1;;
    000) report 'Connection lost. Check the network and enter a fresh code'; continue;;
    *) report 'Authorization failed'; exit 1;;
  esac
  partition=$(json -er '.os_partition // ""' "$reply")
  retry=$(json -er '.retry_disk // ""' "$reply")
  if [ -n "$partition$retry" ]; then
    selection=$(/usr/bin/select-disk "$partition" "$selection" "$retry") || selection=
    [ -n "$selection" ] || { report 'Recorded system disk missing, changed or ambiguous'; exit 1; }
  elif [ -n "$blank" ]; then
    selection=$blank
  else
    report 'Install target changed. Reboot from USB.'
    exit 1
  fi
  disk=${selection%% *}
  target=$(identity)
  host=$(json -er '"Host \(.name), generation \(.generation)"' "$reply")
  report "$host"
  report "$target"
  report 'All data on this disk, including local VMs, will be erased.'
  report 'Type erase to install or Enter to cancel'
  IFS= read -r confirmation <&3 || { report 'Console input closed'; exit 1; }
  [ "$confirmation" = erase ] || { report 'Cancelled'; exit 1; }
  [ "$selection" = "$(/usr/bin/select-disk "$partition" "$selection" "$retry")" ] &&
    [ "$target" = "$(identity)" ] || { report 'Disk changed'; exit 1; }
  interfaces=$(printf %s "$interfaces" | json -c --arg disk "${selection##* }" '.install_disk=$disk')
  grant=$(json -er .token "$reply")
  status=$(request answer "$grant") || status=000
  unset grant
  case "$status" in
    200) answer=$(cat "$reply"); report 'Authorized'; break;;
    401) report 'Grant expired. Enter a fresh code';;
    *) report 'Check enrollment status before retrying'; exit 1;;
  esac
done
