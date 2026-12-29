#!/usr/bin/env bash
set -Eeuo pipefail
trap 'printf "Storage check failed at line %s (exit %s, pipeline [%s])\n" "$LINENO" "$?" "${PIPESTATUS[*]}" >&2' ERR
[[ $(systemd-detect-virt --container) == none ]] || exit 0
if [[ ${1:-} != --locked ]]; then
  args=()
  # A previous scan already remounted existing stores. Don't queue behind it.
  if [[ ${1:-} == --existing ]]; then args+=(--nonblock --conflict-exit-code 75); fi
  exec flock --close "${args[@]}" /run/homelab-storage.lock bash "$0" --locked "$@"
fi
shift
[[ $# == 0 || ( $# == 1 && $1 == --existing ) ]] || exit 2
node=$(hostname -s)
owner=homelab.$node
registered=$(pvesh get /storage --output-format json | python3 -c '
import json,sys
stores = [s for s in json.load(sys.stdin) if s["storage"] == "homelab"]
for s in stores:
    if (s["type"], s.get("vgname"), s.get("thinpool")) != ("lvmthin", "homelab", "guests"):
        sys.exit("Storage ID homelab is already used by a different datastore")
print(len(stores))')
inspect_pool() {
  local info missing tag
  info=$(vgs --noheadings --units b --nosuffix -o vg_extent_count,vg_extent_size,vg_missing_pv_count,vg_tags --select vg_name=homelab)
  if [[ -z $info ]]; then
    [[ $registered == 0 ]] || { echo 'Missing homelab volume group' >&2; exit 1; }
    extents=0
    return
  fi
  read -r extents unit missing tag <<< "$info"
  [[ $info != *$'\n'* && $missing == 0 && $tag == "$owner" ]] ||
    { echo 'Duplicate, incomplete or foreign homelab group. Check the physical volumes.' >&2; exit 1; }
}
inspect_pool
udevadm settle
disks=$(lsblk -dnpo NAME,TYPE,RO,RM)
while read -r disk type ro removable; do
  [[ $type == disk && $ro$removable == 00 ]] || continue
  case $(readlink -f "/sys/class/block/${disk##*/}/device") in
    */usb*|*/virtual/*) continue ;;
    */pci*) ;;
    *) continue ;;
  esac
  layout=$(lsblk -nr -o TYPE "$disk")
  [[ $layout == disk ]] || continue
  signature=$(lsblk -dnro FSTYPE,LABEL "$disk")
  if [[ $signature != "ext4 homelab-data" ]]; then
    [[ ${1:-} != --existing ]] || continue
    signatures=$(wipefs --no-act --noheadings --output TYPE "$disk")
    [[ -z $signatures ]] || continue
    sequence=$(cat "/sys/class/block/${disk##*/}/diskseq")
    writes=$(awk '{print $5, $7, $12, $14}' "/sys/class/block/${disk##*/}/stat")
    size=$(blockdev --getsize64 "$disk")
    (( size > 0 )) || continue
    echo "Checking $disk ($size bytes) before provisioning"
    # cmp -s suppresses read errors. A difference is normal, an I/O error
    # needs attention and must reach the storage service's journal.
    if cmp -n "$size" "$disk" /dev/zero >/dev/null; then
      :
    else
      status=$?
      if (( status != 1 )); then
        echo "Preserving $disk after a failed blank check (cmp exit $status)" >&2
        exit "$status"
      fi
      echo "Preserving $disk (nonzero)"
      continue
    fi
    [[ $(cat "/sys/class/block/${disk##*/}/diskseq") == "$sequence" && $(lsblk -nr -o TYPE "$disk") == disk &&
       $(blockdev --getsize64 "$disk") == "$size" && $(lsblk -nr -o RO,RM "$disk") == "0 0" &&
       $(awk '{print $5, $7, $12, $14}' "/sys/class/block/${disk##*/}/stat") == "$writes" ]] ||
      { echo "Drive $disk changed during the blank check" >&2; exit 1; }
    if (( extents == 0 )); then
      vgcreate --addtag "$owner" homelab "$disk" </dev/null
    else
      vgextend homelab "$disk" </dev/null
    fi
    inspect_pool
    echo 'Added a blank drive to homelab'
    continue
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
  mounted=$(findmnt -n -o UUID -M "$path")
  [[ $mounted == "$uuid" ]] || { echo "Wrong filesystem mounted at $path for $disk" >&2; exit 1; }
  if ! grep -Fxq "dir: $id" /etc/pve/storage.cfg; then
    pvesm add dir "$id" --nodes "$node" --path "$path" --is_mountpoint 1 --content images,rootdir
    echo "Added $id"
  fi
done <<< "$disks"
(( extents > 0 )) || exit 0
target=$((extents * 90 / 100))
pool=$(lvs --noheadings --units b --nosuffix -o lv_attr,lv_size --select 'vg_name=homelab && lv_name=guests')
if [[ -z $pool ]]; then
  lvcreate --type thin-pool -l "$target" -n guests homelab
  echo 'Added guests thin pool'
else
  read -r attributes bytes <<< "$pool"
  [[ $attributes == t* ]] || { echo 'homelab/guests is not a thin pool' >&2; exit 1; }
  if (( target * unit > bytes )); then
    lvextend -l "$target" homelab/guests
    echo 'Extended guests thin pool'
  fi
fi
if [[ $registered == 0 ]]; then
  pvesm add lvmthin homelab --nodes "$node" --vgname homelab --thinpool guests --content images
  echo 'Added homelab datastore'
fi
