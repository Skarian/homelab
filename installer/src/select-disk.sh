#!/bin/sh
set -eu
partition=${1:-}
confirmed=${2:-}
retry=${3:-}
[ "$retry" != unknown ] || exit 1
udevadm settle

os_layout() {
  layout=$(lsblk -nr -o TYPE,PARTN,PARTTYPE,PARTUUID,FSTYPE "$1") || return 1
  printf '%s\n' "$layout" | awk -v id="$partition" '
    $1 != "part" {next}
    $2 == 1 && $3 == "21686148-6449-6e6f-744e-656564454649" && NF == 4 {next}
    $2 == 2 && $3 == "c12a7328-f81f-11d2-ba4b-00a0c93ec93b" && ($5 == "vfat" || (!id && NF == 4)) {efi++; next}
    $2 == 3 && $3 == "e6d6d379-f507-44c2-a23c-238f2a3df928" && (!id || $4 == id) && ($5 == "LVM2_member" || (!id && NF == 4)) {os++; next}
    {unsafe++}
    END {exit !(os == 1 && efi == 1 && !unsafe)}'
}

candidates=$(for device in /sys/block/*; do
  name=${device##*/}
  case $(readlink -f "$device") in
    */usb*|*/virtual/*) continue;;
    */pci*) ;;
    *) continue;;
  esac
  [ "$(cat "$device/removable")$(cat "$device/ro")" = 00 ] || continue
  properties=$(udevadm info -q property "$device")
  printf '%s\n' "$properties" | grep -qE '^(ID_BUS=usb|ID_PATH=.*usb.*|ID_CDROM=1)$' && continue
  sectors=$(cat "$device/size")
  [ "$sectors" -gt 0 ] || continue
  serial=$(printf '%s\n' "$properties" | grep -E '^ID_(WWN|SERIAL)=.+' | LC_ALL=C sort)
  fingerprint=unknown
  if [ -n "$serial" ]; then
    fingerprint=$(printf '%s\n%s\n' "$serial" "$sectors" | sha256sum)
    fingerprint=${fingerprint%% *}
  fi
  if [ -n "$retry" ]; then
    [ "$fingerprint" = "$retry" ] || continue
  elif [ -n "$partition" ]; then
    os_layout "/dev/$name" || continue
  else
    [ "$(lsblk -nro TYPE "/dev/$name")" = disk ] || continue
    printf '%s\n' "$properties" | grep -qE '^ID_(FS_TYPE|PART_TABLE_TYPE|FS_LABEL)=' && continue
  fi
  sequence=$(cat "$device/diskseq")
  writes=$(awk 'NF >= 15 {print $5, $7, $12, $14}' "$device/stat")
  [ -n "$writes" ] || continue
  printf '%s %s %s %s %s\n' "$sectors" "$name" "$sequence" "$writes" "$fingerprint"
done)
if [ -n "$partition$retry" ]; then
  [ "$(printf '%s\n' "$candidates" | grep -c .)" = 1 ] || exit 1
fi
selected=$(printf '%s\n' "$candidates" | LC_ALL=C sort -k1,1n -k2,2 | while read -r sectors name revision; do
  [ -n "$name" ] || exit 1
  mode=blank
  if [ -n "$partition" ] || { [ -n "$retry" ] && os_layout "/dev/$name"; }; then
    mode=system
  elif [ -n "$retry" ]; then
    [ "$(lsblk -nro TYPE "/dev/$name")" = disk ] || continue
  fi
  target="$name $sectors $mode $revision"
  if [ -n "$confirmed" ]; then
    [ "$target" = "$confirmed" ] || continue
  elif [ "$mode" = blank ]; then
    cmp -s -n "$((sectors * 512))" "/dev/$name" /dev/zero || continue
  fi
  echo "$target"
  break
done)
[ -n "$selected" ] || exit 1
echo "$selected"
