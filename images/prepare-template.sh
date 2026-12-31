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
limit=${TEMPLATE_WAIT:-900}
console=$(mktemp)
reader=
finish() {
  if [[ -n $reader ]]; then kill "$reader" 2>/dev/null || true; fi
  rm -f "$console"
}
trap finish EXIT
in_guest() {
  timeout 60 qm guest exec "$id" --timeout 45 -- sh -c "$1" |
    python3 -c 'import json,sys; result=json.load(sys.stdin); print(result.get("out-data", "") + result.get("err-data", ""))'
}
# cloud-init runs once per disk. Remove this unfinished template after a
# failure so that a retry starts from the pinned image again.
fail() {
  set +e
  echo "Template $id failed. $1" >&2
  echo "Last guest console output" >&2
  tail -c 8000 "$console" | tr -cd '\11\12\40-\176' >&2
  if timeout 30 qm guest cmd "$id" ping >/dev/null 2>&1; then
    echo "cloud-init in the guest" >&2
    in_guest 'cloud-init status --long; tail -n 60 /var/log/cloud-init-output.log' >&2
  fi
  timeout 120 qm stop "$id" >&2
  timeout 120 qm destroy "$id" --purge >&2
  exit 1
}
if ! qm status "$id" | grep -q running; then qm start "$id"; fi
python3 - "${QEMU_RUN:-/var/run/qemu-server}/$id.serial0" "$console" >/dev/null 2>&1 <<'PY' &
import socket, sys
with socket.socket(socket.AF_UNIX) as serial, open(sys.argv[2], "ab", buffering=0) as output:
    serial.connect(sys.argv[1])
    while data := serial.recv(65536):
        output.write(data)
PY
reader=$!
deadline=$((SECONDS + limit))
until timeout 30 qm guest cmd "$id" ping >/dev/null 2>&1; do
  qm status "$id" | grep -q running || fail "The guest stopped before its agent responded."
  if (( SECONDS >= deadline )); then fail "The guest agent did not respond within $limit seconds."; fi
  sleep 2
done
result=$(timeout "$((limit + 60))" qm guest exec "$id" --timeout "$limit" -- sh -ec '
  cloud-init status --wait --long
  # On a busy host a disk can appear late. The default 90 seconds then ends the
  # boot in emergency mode, and cloud-init never finishes.
  mkdir -p /etc/systemd/system.conf.d
  printf "[Manager]\nDefaultDeviceTimeoutSec=15min\n" > /etc/systemd/system.conf.d/homelab.conf
  cloud-init clean --logs
  rm -f /var/cache/apt/pkgcache.bin /var/cache/apt/srcpkgcache.bin
  truncate -s 0 /etc/machine-id
  ln -sf /etc/machine-id /var/lib/dbus/machine-id
  rm -f /etc/ssh/ssh_host_*
') || fail "The guest agent stopped answering during cloud-init."
python3 -c 'import json,sys; result=json.load(sys.stdin); print(result); sys.exit(result.get("exitcode", 124))' <<< "$result" ||
  fail "cloud-init failed or did not finish within $limit seconds."
qm shutdown "$id" --timeout 180 || fail "The guest did not shut down."
qm set "$id" --delete cicustom
qm template "$id"
echo "Created template $id"
