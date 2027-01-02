#!/bin/bash
set -euo pipefail

source=$(cd "$(dirname "$0")" && pwd)
output=$(realpath "$1")
work=$(mktemp -d)
cd "$work"

apt-get update
apt-get install --yes ca-certificates curl fdisk squashfs-tools xorriso

downloads=https://enterprise.proxmox.com/iso
curl --fail --silent --show-error "$downloads/SHA256SUMS" |
  grep -E ' +proxmox-ve_[0-9.]+-[0-9]+\.iso$' | sort --version-sort --key 2 | tail -n 1 >checksum
iso=$(awk '{print $2}' checksum)
curl --fail --silent --show-error --remote-name "$downloads/$iso"
sha256sum --check checksum

xorriso -osirrox on -indev "$iso" \
  -extract /efi.img efi.img -extract /pve-installer.squashfs original.squashfs
unsquashfs -no-progress -dest installer original.squashfs

install -m 755 "$source/ask.sh" installer/usr/bin/proxmox-fetch-answer
mv installer/usr/bin/proxmox-auto-installer installer/usr/bin/proxmox-auto-installer.original
install -m 755 "$source/install.sh" installer/usr/bin/proxmox-auto-installer
tools=installer/opt/homelab
mkdir -p "$tools/lib"
cp /usr/bin/curl "$tools"
ldd /usr/bin/curl | awk '/=> \// && !/libc\.so/ {print $3}' | xargs cp --dereference --target-directory "$tools/lib"
mksquashfs installer changed.squashfs -noappend -no-progress -comp zstd

echo 'mode = "iso"' >automatic.toml
uuid=$(xorriso -indev "$iso" -report_system_area cmd | sed -n "s/^-volume_date uuid '\(.*\)'$/\1/p")
xorriso -indev "$iso" -outdev "$output" \
  -map automatic.toml /auto-installer-mode.toml \
  -map "$source/first-start.sh" /proxmox-first-boot \
  -map changed.squashfs /pve-installer.squashfs \
  -boot_image any replay -hfsplus off -boot_image any efi_boot_part=efi.img \
  -volume_date uuid "$uuid"
sfdisk --list "$output" | grep "EFI System"
echo "Built from $iso"
