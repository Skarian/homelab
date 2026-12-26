#!/usr/bin/env bash
set -euo pipefail
storage=$1 id=$2 name=$3 url=$4 sha256=$5
config=$(qm config "$id" 2>/dev/null || true)
if [[ -n $config ]]; then
  grep -Fxq "name: $name-agent-template" <<< "$config" || { echo "VM ID $id is occupied" >&2; exit 1; }
  if grep -qx 'template: 1' <<< "$config"; then exit 0; fi
  grep -Fxq "description: homelab-image-$sha256" <<< "$config" || { echo "Unrecognized unfinished template $id" >&2; exit 1; }
else
image=$(mktemp --suffix=.qcow2 /var/tmp/homelab-XXXXXXXX)
trap 'rm -f "$image"' EXIT
curl --proto '=https' -fsSLo "$image" "$url"
printf '%s  %s\n' "$sha256" "$image" | sha256sum -c -
mkdir -p /var/lib/vz/snippets
content=$(pvesh get /storage/local --output-format json | python3 -c 'import json, sys; print(json.load(sys.stdin)["content"])')
[[ ,$content, == *,snippets,* ]] || content+=,snippets
if [[ $storage == local && ,$content, != *,images,* ]]; then content+=,images; fi
pvesm set local --content "$content"
cat > /var/lib/vz/snippets/install-agent.yml <<'YAML'
#cloud-config
package_update: true
packages: [qemu-guest-agent]
runcmd:
  - [systemctl, enable, --now, qemu-guest-agent]
YAML
display=serial0
# Debian 13's stock GRUB can stall before the kernel without a graphics adapter.
if [[ $name == trixie ]]; then display=std; fi
qm create "$id" --name "$name-agent-template" --description "homelab-image-$sha256" --ostype l26 --memory 2048 --agent 1 \
  --scsihw virtio-scsi-pci --scsi0 "$storage:0,import-from=$image" --boot order=scsi0 \
  --ide2 "$storage:cloudinit" --serial0 socket --vga "$display" --net0 virtio,bridge=vmbr0 \
  --ipconfig0 ip=dhcp --cicustom vendor=local:snippets/install-agent.yml
rm "$image"
trap - EXIT
fi
if ! qm status "$id" | grep -q running; then qm start "$id"; fi
trap 'qm shutdown "$id" || true' EXIT
until qm guest cmd "$id" ping >/dev/null 2>&1; do
  qm status "$id" | grep -q running
  sleep 2
done
qm guest exec "$id" --timeout 0 -- sh -ec '
  cloud-init status --wait --long
  cloud-init clean --logs
  rm -f /var/cache/apt/pkgcache.bin /var/cache/apt/srcpkgcache.bin
  truncate -s 0 /etc/machine-id
  ln -sf /etc/machine-id /var/lib/dbus/machine-id
  rm -f /etc/ssh/ssh_host_*
' |
  python3 -c 'import json,sys; result=json.load(sys.stdin); print(result); sys.exit(result["exitcode"])'
qm shutdown "$id"
trap - EXIT
qm set "$id" --delete cicustom
qm template "$id"
echo "Created template $id"
