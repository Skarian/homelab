client=/opt/enroll
. "$client/endpoint.sh"
exec 3<>"/dev/$(cat /sys/class/tty/tty0/active)"
settings=$(stty -g <&3)
umask 077
reply=$(mktemp /run/install.XXXXXX)
trap 'stty "$settings" <&3; rm -f "$reply" "$reply.err"' EXIT
report() { printf '%s\n' "$1" >&3; }
json() { LD_LIBRARY_PATH="$client/lib" "$client/jq" "$@"; }
stty echo icanon <&3
choose_enrollment
stty "$settings" <&3
interfaces=$(cat /sys/class/net/*/address | json -Rn '{network_interfaces: [inputs | {mac: .}]}')
request() {
  # Keep the reply file private. It can hold a grant or the installer answer.
  # The console gets only the operation, transport error and validated reference.
  if receipt=$(printf 'Authorization: Bearer %s\n' "${2:-}" |
    LD_LIBRARY_PATH="$client/lib" "$client/curl" -qsS --proto '=https' --connect-timeout 10 --max-time 45 \
      --cacert /etc/ssl/certs/ca-certificates.crt -H @- \
      -H 'Content-Type: application/json' --data "$interfaces" -o "$reply" \
      -w '%{http_code} %header{x-homelab-error}' "$url/$1" 2>"$reply.err"); then
    status=${receipt%% *}
    detail="$1 returned HTTP $status"
    ref=${receipt#* }
    case "$ref" in
      ''|*[!0-9a-f-]*) ;;
      *) if [ "${#ref}" = 36 ]; then detail="$detail (reference $ref)"; fi;;
    esac
  else
    detail="$1 failed (curl exit $?) $(json -Rs -c . < "$reply.err")"
    status=000
  fi
  if [ "$status" != 200 ] && { [ "$1" != ready ] || [ "${last_error:-}" != "$detail" ]; }; then
    report "$detail"
    last_error=$detail
  fi
}
# Best effort, and only with a grant or first-boot credential from this lab.
tell() {
  printf 'Authorization: Bearer %s\n' "$2" |
    LD_LIBRARY_PATH="$client/lib" "$client/curl" -qsS --proto '=https' --connect-timeout 10 --max-time 30 \
      --cacert /etc/ssl/certs/ca-certificates.crt -H @- -H 'Content-Type: application/json' \
      --data "$3" -f -o /dev/null "$url/$1" 2>/dev/null
}
# Show the owner a refusal and add it to the private lab history.
refused() {
  report "$1"
  tell installer "$grant" "$(json -nc --arg detail "$1" '{$detail}')" || report 'Could not add this to the lab history'
}
disks() { /usr/bin/select-disk '' '' '' explain || echo 'Could not list the disks'; }
installing() { grep -qsx proxmox-auto-in /proc/[0-9]*/comm; }
# Runs beside the Proxmox installer. A finished install reboots the machine
# and ends this too. If only the installer ended, send the tail of its logs.
watch_install() {
  waited=0
  until installing || [ "$waited" -ge 60 ]; do sleep 1; waited=$((waited + 1)); done
  while installing; do
    tell enroll/progress "$1" '{"phase":"installer"}' || true
    waited=0
    while installing && [ "$waited" -lt 60 ]; do sleep 2; waited=$((waited + 2)); done
  done
  sleep 60
  detail=$(for log in /tmp/auto_installer.log /tmp/install-low-level.log; do echo "$log"; tail -c 3000 "$log" 2>&1; done |
    json -Rsc '{phase: "installer", code: 1, detail: ("The Proxmox installer stopped without restarting\n" + .)}')
  for _ in 1 2 3 4 5; do
    if tell enroll/retry "$1" "$detail"; then return; fi
    sleep 30
  done
}
identity() {
  udevadm info -q property "/sys/block/$disk" | grep -E '^(ID_MODEL|ID_SERIAL|ID_WWN|ID_PATH)=' | LC_ALL=C sort
  printf '/dev/%s (%s MiB)\n' "$disk" "$(( $(cat "/sys/block/$disk/size") / 2048 ))"
}
previous=''
while :; do
  request ready
  case "$status" in
    200) break;;
    409)
      # Only these fixed replies change the advice.
      case "$(cat "$reply")" in
        'generation used') message='This install generation was already used. If Proxmox finished installing, remove the USB and restart. To install again, raise the generation in hosts.json, deploy, then run homelab enrollment open. Retrying.';;
        'approval changed') message='The hosts changed after enrollment was opened. Review them and run homelab enrollment open again. Retrying.';;
        *) message='No eligible install for this machine. Check inventory and network cards. Retrying.';;
      esac;;
    503) message='Waiting for enrollment authorization';;
    000) message='Waiting for enrollment service';;
    429) report 'Reopen enrollment to reset attempts, then reboot from USB'; exit 1;;
    408|5??) message='Enrollment service error. Retrying. If it continues, run homelab logs --lab.';;
    *) report 'Enrollment unavailable. Check the Worker.'; exit 1;;
  esac
  [ "$previous" = "$message" ] || report "$message"
  previous=$message
  sleep 5
done
fresh='' candidate='' selection='' reuse=''
if [ "$(cat "$reply")" = ready ]; then
  fresh=yes
  candidate=$(/usr/bin/select-disk) || candidate=
  if [ -n "$candidate" ]; then
    report "Suggested disk /dev/${candidate%% *}. Only the edges were checked. It may contain data."
  else
    report 'No unpartitioned candidate. Existing data preserved unless you explicitly choose reuse.'
    report "$(disks)"
  fi
  report 'To select an old internal disk, enter reuse instead of the code.'
fi
while :; do
  stty -echo icanon <&3
  report 'Installer code (Enter to cancel)'
  IFS= read -r code <&3 || { report 'Console input closed'; exit 1; }
  stty "$settings" <&3
  case "$code" in
    '') report 'Cancelled'; exit 1;;
    reuse)
      [ -n "$fresh" ] && [ -z "$selection" ] || { report 'Reuse unavailable on a retry or reinstall'; exit 1; }
      available=$(/usr/bin/select-disk '' '' '' list) ||
        { report 'No eligible internal disk for reuse'; report "$(disks)"; exit 1; }
      while read -r disk _; do
        report "Reuse candidate $disk"
        report "$(identity)"
      done <<EOF
$available
EOF
      report 'Type the device name to reuse, such as sda, or Enter to cancel'
      IFS= read -r reuse <&3 || exit 1
      case "$reuse" in ''|list|*[!a-zA-Z0-9_-]*) report 'Cancelled'; exit 1;; esac
      candidate=$(/usr/bin/select-disk '' '' '' "$reuse") || { report 'Disk unavailable for reuse'; exit 1; }
      printf '%s\n' "$available" | grep -Fxq "$candidate" || { report 'Disk changed'; exit 1; }
      report "Selected /dev/$reuse for complete replacement. Check your exports before proceeding."
      continue;;
    [0-9][0-9][0-9][0-9][0-9][0-9]) ;;
    *) report 'Enter six digits'; continue;;
  esac
  [ -z "$fresh" ] || [ -n "$candidate" ] || { report 'Enter reuse to choose an existing disk'; continue; }
  grant=''
  request authorize "$code"
  unset code
  case "$status" in
    200) ;;
    401) report 'Invalid or used code'; continue;;
    409) report 'Install refused. Check the hosts and generation with homelab enrollment status, then enter a fresh code'; continue;;
    424) report 'GitHub dispatch unavailable. No erase authorized. Fix access and enter a fresh code.'; continue;;
    503) report 'Enrollment unavailable. Check enrollment status before retrying.'; exit 1;;
    429) report 'Reopen enrollment to reset attempts, then reboot from USB'; exit 1;;
    000|408|5??) report 'No usable reply. Check the network and enter a fresh code'; continue;;
    *) report 'Authorization failed'; exit 1;;
  esac
  grant=$(json -er .token "$reply")
  partition=$(json -er '.os_partition // ""' "$reply")
  retry=$(json -er '.retry_disk // ""' "$reply")
  if [ -n "$partition$retry" ]; then
    selection=$(/usr/bin/select-disk "$partition" "$selection" "$retry") || selection=
    [ -n "$selection" ] || { refused "Recorded system disk missing, changed or ambiguous
$(disks)"; exit 1; }
  elif [ -n "$candidate" ]; then
    selection=$candidate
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
  if [ -n "$retry" ] && [ "$(printf '%s\n' "$selection" | cut -d' ' -f3)" = reuse ]; then
    # The interrupted install never replaced the earlier data on this disk.
    report 'The last install stopped before it replaced the data on this disk.'
    report 'Type the device name to reuse, such as sda, or Enter to cancel'
    IFS= read -r confirmation <&3 || { report 'Console input closed'; exit 1; }
    [ "$confirmation" = "$disk" ] || { refused 'Cancelled at the disk confirmation'; exit 1; }
  fi
  report 'Type erase to install or Enter to cancel'
  IFS= read -r confirmation <&3 || { report 'Console input closed'; exit 1; }
  [ "$confirmation" = erase ] || { report 'Cancelled'; exit 1; }
  [ "$selection" = "$(/usr/bin/select-disk "$partition" "$selection" "$retry" "$reuse")" ] &&
    [ "$target" = "$(identity)" ] || { refused 'Disk changed'; exit 1; }
  interfaces=$(printf %s "$interfaces" | json -c --arg disk "${selection##* }" '.install_disk=$disk')
  request answer "$grant"
  unset grant
  case "$status" in
    200)
      # Returned to the sourcing fetch-answer script.
      # shellcheck disable=SC2034
      answer=$(cat "$reply")
      report 'Authorized'
      break;;
    401) report 'Grant expired. Enter a fresh code';;
    000|408|5??)
      report 'No usable reply. This disk was not erased, but the install generation may be used.'
      report 'Run homelab enrollment status. If this host is no longer pending, raise its generation in hosts.json, deploy and open enrollment again.'
      exit 1;;
    *) report 'Install refused. Nothing was erased. Check homelab enrollment status before retrying'; exit 1;;
  esac
done
