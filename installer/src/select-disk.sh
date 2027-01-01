#!/bin/sh
set -eu
partition=${1:-}
confirmed=${2:-}
retry=${3:-}
reuse=${4:-}
[ "$retry" != unknown ] || exit 1
[ -z "$reuse" ] || [ -z "$partition$retry" ] || exit 1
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

# Only a console-selected OS target takes this bounded path. The host-side
# unattended spare-drive process still checks every byte.
suggest() {
  size=$((sectors * 512))
  window=1048576
  if [ "$size" -le "$((window * 2))" ]; then
    cmp -s -n "$size" "$1" /dev/zero
  else
    cmp -s -n "$window" "$1" /dev/zero &&
      cmp -s -n "$window" -i "$((size - window)):0" "$1" /dev/zero
  fi
}

bare() { [ "$(lsblk -nro TYPE "$1")" = disk ]; }

# Offer ordinary old OS / data partitions for explicit reuse only. Refuse
# arrays, pools, active consumers, managed data and unknown filesystems.
reusable() {
  printf '%s\n' "$properties" | grep -qE '^ID_FS_LABEL=homelab-data$|^ID_FS_TYPE=(LVM|zfs|.*raid|crypto)' && return 1
  layout=$(lsblk -nro TYPE,RO "$1") || return 1
  printf '%s\n' "$layout" | awk '
    NR == 1 && $1 == "disk" && $2 == 0 {next}
    NR > 1 && $1 == "part" && $2 == 0 {next}
    {bad=1}
    END {exit !(NR && !bad)}' || return 1
  mounts=$(lsblk -nro MOUNTPOINTS "$1") || return 1
  [ -z "$mounts" ] || return 1
  labels=$(lsblk -nro LABEL "$1") || return 1
  printf '%s\n' "$labels" | grep -Fxq homelab-data && return 1
  types=$(lsblk -nro FSTYPE "$1") || return 1
  printf '%s\n' "$types" | awk '
    !/^$|^(ntfs|vfat|exfat|ext[234]|xfs|swap)$/ {bad=1}
    END {exit bad}'
}

# Say why each disk was refused for reuse. Policy stays in reusable().
refusal() {
  case $(readlink -f "$device") in */usb*) echo 'USB drive, never erased'; return;; esac
  properties=$(udevadm info -q property "$device")
  printf '%s\n' "$properties" | grep -qE '^(ID_BUS=usb|ID_PATH=.*usb.*)$' && { echo 'USB drive, never erased'; return; }
  [ "$(cat "$device/removable")" = 0 ] || { echo 'removable drive'; return; }
  [ "$(cat "$device/ro")" = 0 ] || { echo 'read-only'; return; }
  [ "$(cat "$device/size")" -gt 0 ] || { echo 'reports no capacity'; return; }
  disk=/dev/$name
  if { printf '%s\n' "$properties"; lsblk -nro LABEL "$disk"; } | grep -qE '^(ID_FS_LABEL=)?homelab-data$'; then
    echo 'holds a homelab-data volume'
    return
  fi
  found=$(printf '%s\n' "$properties" | sed -n 's/^ID_FS_TYPE=//p'; lsblk -nro FSTYPE "$disk"; lsblk -nro TYPE "$disk")
  case "$found" in
    *LUKS*|*crypt*) echo 'holds a LUKS encrypted volume';;
    *BitLocker*) echo 'holds a BitLocker encrypted volume';;
    *raid*) echo 'member of a RAID array';;
    *zfs*) echo 'member of a ZFS pool';;
    *LVM*|*lvm*) echo 'holds LVM volumes, usually an earlier Proxmox or Linux install';;
    *btrfs*) echo 'holds a btrfs filesystem';;
    *) if [ -n "$(lsblk -nro MOUNTPOINTS "$disk" | tr -d '[:space:]')" ]; then echo 'in use, mounted'
      elif ! printf '%s\n' "$properties" | grep -qE '^ID_(WWN|SERIAL)=.+'; then echo 'reports no serial number'
      elif reusable "$disk"; then echo 'available with reuse'
      else echo 'holds an unrecognized volume'; fi;;
  esac
}
if [ "$reuse" = explain ]; then
  internal=''
  for device in /sys/block/*; do
    name=${device##*/}
    case $(readlink -f "$device") in */virtual/*) continue;; esac
    udevadm info -q property "$device" | grep -qx ID_CDROM=1 && continue
    why=$(refusal)
    case "$why" in USB*) ;; *) internal=yes;; esac
    printf '%s (%s MiB) %s\n' "$name" "$(( $(cat "$device/size") / 2048 ))" "$why"
  done
  [ -n "$internal" ] || echo 'No internal disk is visible. If one is fitted, firmware RAID mode (RAID On, Intel RST or VMD) can hide it. Use AHCI or NVMe mode.'
  exit
fi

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
  if [ -n "$reuse" ]; then
    [ "$reuse" = list ] || [ "$reuse" = "$name" ] || continue
    [ "$fingerprint" != unknown ] || continue
    reusable "/dev/$name" || continue
  elif [ -n "$retry" ]; then
    [ "$fingerprint" = "$retry" ] || continue
  elif [ -n "$partition" ]; then
    os_layout "/dev/$name" || continue
  else
    bare "/dev/$name" || continue
    printf '%s\n' "$properties" | grep -qE '^ID_(FS_TYPE|PART_TABLE_TYPE|FS_LABEL)=' && continue
  fi
  sequence=$(cat "$device/diskseq")
  writes=$(awk 'NF >= 15 {print $5, $7, $12, $14}' "$device/stat")
  [ -n "$writes" ] || continue
  printf '%s %s %s %s %s\n' "$sectors" "$name" "$sequence" "$writes" "$fingerprint"
done)
if [ "$reuse" = list ]; then
  [ -n "$candidates" ] || exit 1
  printf '%s\n' "$candidates" | while read -r sectors name revision; do
    echo "$name $sectors reuse $revision"
  done
  exit
fi
if [ -n "$partition$retry" ]; then
  [ "$(printf '%s\n' "$candidates" | grep -c .)" = 1 ] || exit 1
fi
selected=$(printf '%s\n' "$candidates" | LC_ALL=C sort -k1,1n -k2,2 | while read -r sectors name revision; do
  [ -n "$name" ] || exit 1
  mode=candidate
  if [ -n "$reuse" ]; then
    mode=reuse
  elif [ -n "$partition" ] || { [ -n "$retry" ] && os_layout "/dev/$name"; }; then
    mode=system
  elif [ -n "$retry" ]; then
    # An interrupted install can leave the earlier data in place. Return it
    # as reuse, which the console confirms by device name again.
    properties=$(udevadm info -q property "/sys/block/$name")
    set -- $confirmed
    if [ "${3:-candidate}" = candidate ] && bare "/dev/$name" && { [ -n "$confirmed" ] || suggest "/dev/$name"; }; then
      mode=candidate
    elif [ "${3:-reuse}" = reuse ] && reusable "/dev/$name"; then
      mode=reuse
    else
      continue
    fi
  fi
  target="$name $sectors $mode $revision"
  if [ -n "$confirmed" ]; then
    [ "$target" = "$confirmed" ] || continue
  elif [ "$mode" = candidate ]; then
    suggest "/dev/$name" || continue
  fi
  echo "$target"
  break
done)
[ -n "$selected" ] || exit 1
echo "$selected"
