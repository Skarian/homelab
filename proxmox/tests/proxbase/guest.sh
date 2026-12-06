#!/usr/bin/env bash
# Runs inside the disposable Proxmox node, never on a physical lab host.
set -euo pipefail
test "$(hostname -s)" = pve1
test -c /dev/kvm
grep -m1 -E '^flags.* (vmx|svm)( |$)' /proc/cpuinfo

workdir=$(mktemp -d /tmp/homelab-guest.XXXXXX)
cd "$workdir"
image=cirros-0.6.3-x86_64-disk.img
base=https://github.com/cirros-dev/cirros/releases/download/0.6.3
curl --retry 3 -fsSLo "$image" "$base/$image"
curl --retry 3 -fsSLo SHA256SUMS "$base/SHA256SUMS"
sha256sum --ignore-missing --strict -c SHA256SUMS

pvesm set local --content images,iso,vztmpl,backup,snippets
qm create 401 --name nested-guest-probe --memory 512 --cores 1 \
  --cpu host --kvm 1 --ostype l26 --net0 virtio,bridge=vmbr0 --serial0 socket
trap 'qm stop 401 >/dev/null 2>&1 || true; qm destroy 401 --purge >/dev/null 2>&1 || true' EXIT
qm set 401 --scsihw virtio-scsi-pci --scsi0 "local:0,import-from=$workdir/$image,format=qcow2" --boot order=scsi0
qm start 401

# Capture actual guest console output. A VM status of "running" alone is insufficient.
python3 - <<'PY'
import select
import socket
import time

deadline = time.monotonic() + 300
output = bytearray()
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as console:
    console.settimeout(10)
    console.connect('/var/run/qemu-server/401.serial0')
    console.sendall(b'\r\n')
    while time.monotonic() < deadline:
        if not select.select([console], [], [], 2)[0]:
            continue
        data = console.recv(65536)
        if not data:
            break
        output.extend(data)
        if b'login:' in output or b"login as 'cirros'" in output:
            print(output[-2000:].decode(errors='replace'))
            print('PASS: CirrOS reached its userspace login prompt.')
            break
    else:
        raise SystemExit('Guest boot timed out:\n' + output[-4000:].decode(errors='replace'))
    if b'login:' not in output and b"login as 'cirros'" not in output:
        raise SystemExit('Guest console closed before userspace boot:\n' + output[-4000:].decode(errors='replace'))
PY

pvesh create /nodes/pve1/qemu/401/monitor --command 'info kvm' --output-format json |
  python3 -c 'import json,sys; result=json.load(sys.stdin); print(result); assert "kvm support: enabled" in result.lower(), result'
echo 'PASS: guest userspace booted and QEMU reports KVM enabled.'
