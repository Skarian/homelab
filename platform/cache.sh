#!/usr/bin/env bash
# Prepare only the dedicated blank cache device in the backup appliance.
set -euo pipefail
[[ $(hostname -s) == backup && $(systemd-detect-virt --vm) =~ ^(kvm|qemu)$ ]]
disk=/dev/disk/by-id/virtio-homelab-cache
cache=/srv/homelabcache
[[ -b $disk ]]
device=$(readlink -f "$disk")
[[ $device =~ ^/dev/vd[a-z]+$ && $(blockdev --getsize64 "$device") == 68719476736 ]]
[[ $(lsblk -nro TYPE "$device") == disk && $(lsblk -nro SERIAL "$device") == homelab-cache ]]
if mountpoint -q "$cache"; then
  [[ $(findmnt -nr -o MAJ:MIN "$cache") == "$(lsblk -nro MAJ:MIN "$device")" ]]
  [[ $(blkid -s LABEL -o value "$device") == homelab-cache ]]
  exit 0
fi
[[ -z $(lsblk -nro MOUNTPOINTS "$device") && -z $(ls -A "/sys/class/block/${device##*/}/holders") ]]
if [[ -d $cache ]]; then [[ -z $(ls -A "$cache") ]]; fi
signatures=$(wipefs -n --noheadings --output TYPE "$device" | xargs)
if [[ -z $signatures ]]; then
  counters() {
    cat "/sys/class/block/${device##*/}/diskseq"
    awk '{print $5, $7, $12, $14}' "/sys/class/block/${device##*/}/stat"
  }
  before=$(counters)
  # The default read-ahead makes this full read about six times slower in a VM.
  readahead=$(blockdev --getra "$device")
  blockdev --setra 8192 "$device"
  cmp -n 68719476736 "$device" /dev/zero
  blockdev --setra "$readahead" "$device"
  [[ $(readlink -f "$disk") == "$device" && $(counters) == "$before" ]]
  mkfs.ext4 -q -L homelab-cache "$device"
  echo "Initialized the blank PBS cache"
else
  [[ $signatures == ext4 && $(blkid -s LABEL -o value "$device") == homelab-cache ]]
fi
