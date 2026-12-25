#!/usr/bin/env bash
set -euo pipefail
storage=$1
config=$(qm config 9001 2>/dev/null || true)
if [[ -n $config ]]; then
  grep -qx 'name: debian-agent-template' <<< "$config"
  if grep -qx 'template: 1' <<< "$config"; then exit 0; fi
else
base=https://cloud.debian.org/images/cloud/bookworm/latest
image=/var/tmp/debian-12-genericcloud-amd64.qcow2
curl -fsSLo "$image" "$base/debian-12-genericcloud-amd64.qcow2"
curl -fsSL "$base/SHA512SUMS" | grep ' debian-12-genericcloud-amd64.qcow2$' |
  sed "s|  .*|  $image|" | sha512sum -c -
mkdir -p /var/lib/vz/snippets
pvesm set local --content images,iso,vztmpl,backup,snippets
cat > /var/lib/vz/snippets/install-agent.yml <<'YAML'
#cloud-config
package_update: true
packages: [qemu-guest-agent]
runcmd:
  - [systemctl, enable, --now, qemu-guest-agent]
YAML
qm create 9001 --name debian-agent-template --ostype l26 --memory 2048 --agent 1 \
  --scsihw virtio-scsi-pci --scsi0 "$storage:0,import-from=$image" --boot order=scsi0 \
  --ide2 "$storage:cloudinit" --serial0 socket --vga serial0 --net0 virtio,bridge=vmbr0 \
  --ipconfig0 ip=dhcp --cicustom vendor=local:snippets/install-agent.yml
rm "$image"
fi
if ! qm status 9001 | grep -q running; then qm start 9001; fi
until qm guest cmd 9001 ping >/dev/null 2>&1; do
  qm status 9001 | grep -q running
  sleep 2
done
qm guest exec 9001 -- sh -ec '
  cloud-init status --wait
  cloud-init clean --logs
  rm -f /var/cache/apt/pkgcache.bin /var/cache/apt/srcpkgcache.bin
  truncate -s 0 /etc/machine-id
  ln -sf /etc/machine-id /var/lib/dbus/machine-id
  rm -f /etc/ssh/ssh_host_*
' |
  python3 -c 'import json,sys; result=json.load(sys.stdin); print(result); sys.exit(result["exitcode"])'
qm shutdown 9001
qm set 9001 --delete cicustom
qm template 9001
echo 'Created template 9001'
