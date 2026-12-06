#!/usr/bin/env bash
# Runs inside the disposable Proxmox node, never on a physical lab host.
set -euo pipefail

workdir=$(mktemp -d /tmp/homelab-guest.XXXXXX)
cd "$workdir"
image=cirros-0.6.3-x86_64-disk.img
base=https://github.com/cirros-dev/cirros/releases/download/0.6.3
curl -fsSLo "$image" "$base/$image"
curl -fsSLo SHA256SUMS "$base/SHA256SUMS"
sha256sum --ignore-missing --strict -c SHA256SUMS

pvesm set local --content images,iso,vztmpl,backup,snippets
qm create 401 --name nested-guest-probe --memory 512 --cores 1 \
  --cpu host --kvm 1 --ostype l26 --net0 virtio,bridge=vmbr0 --serial0 socket
trap 'qm stop 401 >/dev/null 2>&1 || true; qm destroy 401 --purge >/dev/null 2>&1 || true' EXIT
qm set 401 --scsihw virtio-scsi-pci --scsi0 "local:0,import-from=$workdir/$image,format=qcow2" --boot order=scsi0
qm start 401

# Capture actual guest console output. A VM status of "running" alone is insufficient.
python3 - <<'PY'
import socket

output = bytearray()
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as console:
    console.connect('/var/run/qemu-server/401.serial0')
    console.sendall(b'\r\n')
    while True:
        data = console.recv(65536)
        if not data:
            raise SystemExit('Guest console closed before userspace boot:\n' + output[-4000:].decode(errors='replace'))
        output.extend(data)
        print(data.decode(errors='replace'), end='', flush=True)
        if b'login:' in output or b"login as 'cirros'" in output:
            print('PASS: CirrOS reached its userspace login prompt.')
            break
PY

pvesh create /nodes/pve1/qemu/401/monitor --command 'info kvm' --output-format json |
  python3 -c 'import json,sys; result=json.load(sys.stdin); print(result); assert "kvm support: enabled" in result.lower(), result'
echo 'PASS: guest userspace booted and QEMU reports KVM enabled.'
