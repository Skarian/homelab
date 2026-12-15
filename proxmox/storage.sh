#!/usr/bin/env bash
# Standalone hosts only. Never adopt a disk just because it has no partition table.
set -euo pipefail
while read -r disk type ro removable; do
  [[ $type == disk && $ro$removable == 00 ]] || continue
  case $(readlink -f "/sys/class/block/${disk##*/}/device") in
    */usb*|*/virtual/*) continue ;;
    */pci*) ;;
    *) continue ;;
  esac
  [[ $(lsblk -nr -o TYPE "$disk") == disk ]] || continue
  if [[ $(lsblk -dnro FSTYPE,LABEL "$disk") != "ext4 homelab-data" ]]; then
    size=$(blockdev --getsize64 "$disk")
    (( size > 0 )) || continue
    echo "Checking $disk ($size bytes) before provisioning"
    if ! cmp -s -n "$size" "$disk" /dev/zero; then
      echo "Preserving $disk (nonzero or unreadable)"
      continue
    fi
    mkfs.ext4 -q -F -L homelab-data "$disk"
  fi
  uuid=$(blkid -p -s UUID -o value "$disk")
  id=data-$uuid
  path=/mnt/pve/$id
  mkdir -p "$path"
  if ! grep -q "^UUID=$uuid " /etc/fstab; then
    echo "UUID=$uuid $path ext4 defaults,nofail 0 2" >> /etc/fstab
    systemctl daemon-reload
  fi
  mountpoint -q "$path" || mount "$path"
  [[ $(findmnt -n -o UUID -M "$path") == "$uuid" ]]
  if ! grep -Fxq "dir: $id" /etc/pve/storage.cfg; then
    pvesm add dir "$id" --path "$path" --is_mountpoint 1 --content images,rootdir
    echo "Added $id"
  fi
done < <(lsblk -dnpo NAME,TYPE,RO,RM)
