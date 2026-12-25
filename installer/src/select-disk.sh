#!/bin/sh
set -eu
partition=${1:-}
confirmed=${2:-}
udevadm settle

os_layout() {
  layout=$(lsblk -nr -o TYPE,PARTN,PARTTYPE,PARTUUID,FSTYPE "$1") || return 1
  printf '%s\n' "$layout" | awk -v id="$partition" '
    $1 != "part" {next}
    $2 == 1 && $3 == "21686148-6449-6e6f-744e-656564454649" && NF == 4 {next}
    $2 == 2 && $3 == "c12a7328-f81f-11d2-ba4b-00a0c93ec93b" && $5 == "vfat" {efi++; next}
    $2 == 3 && $3 == "e6d6d379-f507-44c2-a23c-238f2a3df928" && $4 == id && $5 == "LVM2_member" {os++; next}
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
  if [ -n "$partition" ]; then
    os_layout "/dev/$name" || continue
  else
    [ "$(lsblk -nro TYPE "/dev/$name")" = disk ] || continue
    printf '%s\n' "$properties" | grep -qE '^ID_(FS_TYPE|PART_TABLE_TYPE)=' && continue
  fi
  sectors=$(cat "$device/size")
  [ "$sectors" -gt 0 ] || continue
  sequence=$(cat "$device/diskseq")
  writes=$(awk 'NF >= 15 {print $5, $7, $12, $14}' "$device/stat")
  [ -n "$writes" ] || continue
  printf '%s %s %s %s\n' "$sectors" "$name" "$sequence" "$writes"
done)
if [ -n "$partition" ]; then
  [ "$(printf '%s\n' "$candidates" | grep -c .)" = 1 ] || exit 1
fi
selected=$(printf '%s\n' "$candidates" | LC_ALL=C sort -k1,1n -k2,2 | while read -r sectors name revision; do
  [ -n "$name" ] || exit 1
  target="$name $sectors $revision"
  if [ -n "$confirmed" ]; then
    [ "$target" = "$confirmed" ] || continue
  elif [ -z "$partition" ]; then
    cmp -s -n "$((sectors * 512))" "/dev/$name" /dev/zero || continue
  fi
  echo "$target"
  break
done)
[ -n "$selected" ] || exit 1
echo "$selected"
