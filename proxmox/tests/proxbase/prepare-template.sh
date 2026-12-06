#!/usr/bin/env bash
# Fixture setup inside the disposable Proxmox node. The app VM is created by Terraform.
set -euo pipefail
mkdir -p /var/lib/vz/snippets
pvesm set local --content images,iso,vztmpl,backup,snippets
cat > /var/lib/vz/snippets/install-agent.yml <<'YAML'
#cloud-config
package_update: true
packages: [qemu-guest-agent]
runcmd:
  - [systemctl, enable, --now, qemu-guest-agent]
YAML
qm clone 9000 9001 --full 1 --name debian-agent-template --storage local
qm set 9001 --ipconfig0 ip=dhcp --cicustom vendor=local:snippets/install-agent.yml
qm start 9001
until qm guest cmd 9001 ping >/dev/null 2>&1; do
  qm status 9001 | grep -q running
  sleep 2
done
# Debian 12's cloud-init removes machine-id with --machine-id. Keep an empty
# file so systemd can initialize it while the root filesystem is read-only.
qm guest exec 9001 -- sh -c 'cloud-init status --wait && cloud-init clean --logs && truncate -s 0 /etc/machine-id && ln -sf /etc/machine-id /var/lib/dbus/machine-id' |
  python3 -c 'import json,sys; result=json.load(sys.stdin); print(result); sys.exit(result["exitcode"])'
qm shutdown 9001
qm set 9001 --delete cicustom
qm template 9001
