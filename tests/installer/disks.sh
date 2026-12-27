#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sed 's|/sys/block|./block|g; s|/dev/$name|./drives/$name|g' installer/src/select-disk.sh > "$work/select"
cd "$work"
export PATH="$work:$PATH"
mkdir block drives pci
printf '%s\n' '#!/bin/sh' '[ "$1" = settle ] || cat "$4/properties"' > udevadm
cat > lsblk <<'SH'
#!/bin/sh
for arg do disk=${arg##*/}; done
case "$2" in
  TYPE,RO|MOUNTPOINTS|FSTYPE|LABEL) cat "block/$disk/$2";;
  *) cat "block/$disk/layout";;
esac
SH
chmod +x udevadm lsblk
add() {
  local dir=pci/$1
  mkdir "$dir"
  ln -s "../$dir" "block/$1"
  echo 0 > "$dir/removable"
  echo 0 > "$dir/ro"
  echo 15 > "$dir/diskseq"
  echo '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0' > "$dir/stat"
  echo "$2" > "$dir/size"
  : > "$dir/properties"
  echo disk > "$dir/layout"
  echo 'disk 0' > "$dir/TYPE,RO"
  touch "$dir/MOUNTPOINTS" "$dir/FSTYPE" "$dir/LABEL"
  truncate -s "$((512 * $2))" "drives/$1"
}
refuse() {
  if sh select "$@"; then echo 'Unsafe disk accepted' >&2; exit 1; fi
}
add sda 64
echo ID_BUS=usb > pci/sda/properties
add sdb 128
echo ID_FS_TYPE=LVM2_member > pci/sdb/properties
add sdc 192
echo ID_FS_LABEL=homelab-data > pci/sdc/properties
echo ID_FS_TYPE=ext4 >> pci/sdc/properties
add sdd 256
printf X | dd of=drives/sdd bs=1 seek=$((256*512-1)) conv=notrunc status=none
add sde 320
truncate -s 1024 drives/sde
add sdf 384
echo 1 > pci/sdf/removable
add sdg 448
echo 1 > pci/sdg/ro
add sdh 256
echo ID_PART_TABLE_TYPE=gpt > pci/sdh/properties
add sdi 256
mv pci/sdi pci/usb1
ln -sfn ../pci/usb1 block/sdi
refuse
# The 2 TiB sparse disk has private bytes in the middle. It may be
# suggested for explicit erase, never classified as verified blank.
add nvme9n1 4294967296
printf X | dd of=drives/nvme9n1 bs=1 seek=1099511627776 conv=notrunc status=none
cat > ./cmp <<'SH'
#!/bin/sh
[ "$2" = -n ] && [ "$3" -le 2097152 ] || { echo unbounded >> oversized; exit 1; }
echo "$3" >> reads
exec /usr/bin/cmp "$@"
SH
chmod +x cmp
[[ $(sh select) == 'nvme9n1 4294967296 candidate '* ]]
[[ ! -e oversized && $(grep -cx 1048576 reads) == 2 ]]
printf X | dd of=drives/nvme9n1 bs=1 seek=$((4294967296*512-1)) conv=notrunc status=none
refuse
rm cmp
echo 'PASS: bounded reads of a 2 TiB suggested OS target, nonzero tail refused'

# Reuse is an explicit, serial-bound selection. A changed disk must
# disappear from the list even when its kernel name stays the same.
for disk in sda sdb sdc sdf sdg sdh; do echo ID_SERIAL="$disk" >> "pci/$disk/properties"; done
printf 'disk 0\npart 0\npart 0\n' > pci/sdh/TYPE,RO
printf '\nvfat\nntfs\n' > pci/sdh/FSTYPE
offer=$(sh select '' '' '' list)
[[ $offer == 'sdh 256 reuse '* && $offer != *$'\n'* ]]
[[ $(sh select '' '' '' sdh) == "$offer" ]]
[[ $(sh select '' "$offer" '' sdh) == "$offer" ]]
refuse '' "$offer"
refuse unexpected '' '' sdh
refuse '' '' unknown sdh
for disk in sda sdb sdc sdf sdg sdi nvme9n1; do refuse '' '' '' "$disk"; done
for spec in MOUNTPOINTS:/boot LABEL:homelab-data FSTYPE:LVM2_member FSTYPE:crypto_LUKS FSTYPE:zfs_member FSTYPE:linux_raid_member; do
  echo "${spec#*:}" >> "pci/sdh/${spec%%:*}"
  refuse '' "$offer" '' sdh
  sed -i '$d' "pci/sdh/${spec%%:*}"
done
echo 'lvm 0' >> pci/sdh/TYPE,RO
refuse '' "$offer" '' sdh
sed -i '$d' pci/sdh/TYPE,RO
echo ID_SERIAL=changed >> pci/sdh/properties
refuse '' "$offer" '' sdh
echo 'PASS: explicit OS reuse, protected devices and identity changes'
add nvme1n1 1024
add nvme0n1 512
echo ID_SERIAL=system > pci/nvme0n1/properties
add sdz 512
initial=$(sh select)
[[ $initial == 'nvme0n1 512 '* ]]
[[ $(sh select '' "$initial") == "$initial" ]]
fingerprint=${initial##* }
[[ $fingerprint =~ ^[a-f0-9]{64}$ ]]
[[ $(sh select '' '' "$fingerprint") == "$initial" ]]
printf '%s\n' '#!/bin/sh' 'exit 1' > ./cmp
chmod +x cmp
refuse '' '' "$fingerprint"
[[ $(sh select '' "$initial" "$fingerprint") == "$initial" ]]
rm cmp
refuse '' '' unknown
echo 16 > pci/nvme0n1/diskseq
refuse '' "$initial"
refuse '' "$initial" "$fingerprint"
echo 15 > pci/nvme0n1/diskseq
echo '0 0 0 0 1 0 8 0 0 0 0 0 0 0 0 0 0' > pci/nvme0n1/stat
refuse '' "$initial"
id=7a54ec8d-076e-434e-902e-f87e37c60a90
refuse "$id"
cat > pci/nvme1n1/layout <<EOF
disk
part 1 21686148-6449-6e6f-744e-656564454649 bios
part 2 c12a7328-f81f-11d2-ba4b-00a0c93ec93b esp vfat
part 3 e6d6d379-f507-44c2-a23c-238f2a3df928 $id LVM2_member
lvm
EOF
reinstall=$(sh select "$id")
[[ $reinstall == 'nvme1n1 1024 '* ]]
[[ $(sh select "$id" "$reinstall") == "$reinstall" ]]
cp pci/nvme1n1/layout pci/nvme0n1/layout
[[ $(sh select '' '' "$fingerprint") == 'nvme0n1 512 '* ]]
echo ID_SERIAL=system > pci/sdz/properties
refuse '' '' "$fingerprint"
echo disk > pci/nvme0n1/layout
echo ID_SERIAL=other > pci/sdz/properties
cp pci/nvme1n1/layout pci/sdz/layout
refuse "$id"
echo disk > pci/sdz/layout
echo 'part 4 additional data ext4' >> pci/nvme1n1/layout
refuse "$id"
echo 'PASS: disk selection, re-enumeration, write, duplicate and protected layout checks'
