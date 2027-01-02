#!/bin/bash
set -euo pipefail
[[ $# == 0 ]] || exit 0

tools=/opt/homelab
console=/dev/$(cat /sys/class/tty/tty0/active)
exec 3>&1 <"$console" >"$console"
stty echo icanon

bold=$'\e[1m' red=$'\e[31m' normal=$'\e[0m'

ask() {
  local question=${1%%$'\n'*}
  printf '\n%s%s%s%s\n' "$bold" "$question" "$normal" "${1#"$question"}"
  read -r -p '> ' answer
}

problem() { printf '%s%s%s\n' "$red" "$1" "$normal"; }

curl() {
  LD_LIBRARY_PATH=$tools/lib "$tools/curl" --silent --connect-timeout 10 --max-time 45 \
    --cacert /etc/ssl/certs/ca-certificates.crt "$@"
}

ask_domain() {
  while :; do
    ask 'Which domain does your homelab use?'
    domain=${answer,,}
    if [[ ! $domain =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]]; then
      problem 'Enter a domain, such as example.com.'
    elif curl --output /dev/null "https://enroll.$domain"; then
      return
    else
      problem "Could not reach enroll.$domain. Check the domain and the network cable."
    fi
  done
}

ask_code() {
  while :; do
    ask "Enter the code from 1Password.
It's in the \"$domain\" vault, under \"USB Installer Enrollment\"."
    if ! key=$(curl --fail-with-body --data-raw "${answer// /}" "https://enroll.$domain"); then
      problem "${key:-Could not reach enroll.$domain. Check the network cable.}"
    elif [[ $key =~ ^tskey-auth-[A-Za-z0-9-]+$ ]]; then
      return
    else
      problem "enroll.$domain did not send a Tailscale key. Run \"homelab setup\" again on your computer."
    fi
  done
}

ask_name() {
  while :; do
    ask 'What should this server be called?'
    name=${answer,,}
    [[ ! $name =~ ^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 0
    problem 'Use letters, numbers and hyphens, such as proxmox-1.'
  done
}

internal_disks() {
  local disk properties
  for disk in $(lsblk --nodeps --noheadings --bytes --sort SIZE --output NAME); do
    case $(readlink -f "/sys/block/$disk") in
      */usb* | */virtual/*) continue ;;
      */pci*) ;;
      *) continue ;;
    esac
    [[ $(cat "/sys/block/$disk/removable" "/sys/block/$disk/ro") == $'0\n0' ]] || continue
    [[ $(cat "/sys/block/$disk/size") -gt 0 ]] || continue
    properties=$(udevadm info --query property "/sys/block/$disk")
    ! grep -qE '^(ID_BUS=usb|ID_PATH=.*usb.*|ID_CDROM=1)$' <<<"$properties" || continue
    echo "$disk"
  done
}

describe() {
  local model size
  model=$(lsblk --nodeps --noheadings --output MODEL "/dev/$1" | xargs)
  size=$(awk '{gb = $1 * 512 / 1e9; print gb < 1000 ? sprintf("%.0f GB", gb) : sprintf("%.3g TB", gb / 1000)}' \
    "/sys/block/$1/size")
  echo "${model:-$1}, $size"
}

contents() {
  local partitions
  partitions=$(lsblk --noheadings --raw --output NAME "/dev/$1" | tail -n +2)
  if [[ -z $partitions ]] && cmp --silent --bytes=1048576 "/dev/$1" /dev/zero; then
    echo empty
  else
    echo 'has files'
  fi
}

choose_disk() {
  local disks number
  mapfile -t disks < <(internal_disks)
  if [[ ${#disks[@]} == 0 ]]; then
    problem 'This machine has no internal disk that Proxmox can use.
If it has one, look for RAID, RST or VMD in its BIOS settings and switch to AHCI or NVMe.'
    exit 1
  fi
  disk=${disks[0]}
  [[ ${#disks[@]} -gt 1 ]] || return 0

  local question=$'Which disk should Proxmox be installed on?\n'
  for number in "${!disks[@]}"; do
    question+=$'\n'"  $((number + 1)). $(describe "${disks[number]}"), $(contents "${disks[number]}")"
  done
  while :; do
    ask "$question"$'\n\nPress Enter for 1, or type another number.'
    number=${answer:-1}
    if [[ $number =~ ^[1-9][0-9]?$ && $number -le ${#disks[@]} ]]; then
      disk=${disks[number - 1]}
      return
    fi
    problem "Type a number from 1 to ${#disks[@]}."
  done
}

storage_group() {
  lsblk --noheadings --raw --paths --output NAME "/dev/$disk" |
    xargs pvs --noheadings --options vg_uuid 2>/dev/null | xargs || true
}

joined_disks() {
  local group partition
  group=$(storage_group)
  [[ -n $group ]] || return 0
  for partition in $(pvs --noheadings --options pv_name --select "vg_uuid=$group" 2>/dev/null); do
    [[ $partition == /dev/* ]] || continue
    lsblk --inverse --noheadings --raw --output NAME,TYPE "$partition" | awk '$2 == "disk" {print $1}'
  done | sort --unique | grep --invert-match --line-regexp "$disk" || true
}

confirm_erase() {
  local chosen other question
  chosen=$(describe "$disk")
  mapfile -t joined < <(joined_disks)
  question="Everything on $chosen will be erased."
  if [[ ${#joined[@]} -gt 0 ]]; then
    question=$'Everything on these disks will be erased:\n\n'"  $chosen"
    for other in "${joined[@]}"; do
      question+=$'\n'"  $(describe "$other") (joined to the ${chosen%, *})"
    done
  fi
  ask "$question

Type \"erase\" to continue, or press Enter to choose again."
  [[ ${answer,,} == erase ]]
}

erase_joined_disks() {
  [[ ${#joined[@]} -gt 0 ]] || return 0
  vgremove --force --force --yes --select "vg_uuid=$(storage_group)" >/dev/null 2>&1 || true
  local other
  for other in "${joined[@]}"; do
    wipefs --all --force "/dev/$other" >/dev/null
    dd if=/dev/zero of="/dev/$other" bs=1M count=16 status=none
  done
}

prepare_first_start() {
  sed "s/TAILSCALE_KEY/$key/" /cdrom/proxmox-first-boot >/run/first-start
  chmod 600 /run/first-start
  mount --bind /run/first-start /cdrom/proxmox-first-boot
}

print_answers() {
  cat <<EOF
[global]
keyboard = "en-us"
country = "us"
timezone = "UTC"
fqdn = "$name.$domain"
mailto = "root@$domain"
root-password = "$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')"

[network]
source = "from-dhcp"

[disk-setup]
filesystem = "ext4"
filter.DEVNAME = "/dev/$disk"

[first-boot]
source = "from-iso"
ordering = "network-online"
EOF
}

printf '\e[H\e[2J%sSet up a new server%s\n' "$bold" "$normal"
ask_domain
ask_code
ask_name
choose_disk
until confirm_erase; do choose_disk; done
erase_joined_disks
prepare_first_start
echo "$name" >/run/server-name
print_answers >&3
