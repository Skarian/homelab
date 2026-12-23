#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
work=${RUNNER_TEMP:-/tmp}/homelab-iso
mkdir -p "$work"
marker=homelab-data-disk-marker
usb_token=$(openssl rand -hex 32)
api() { curl -fsS -H 'Authorization: Bearer deploy-test-token' "http://127.0.0.1:8787/$1" "${@:2}"; }

ssh-keygen -q -t ed25519 -N '' -C recovery -f "$work/recovery"
npx wrangler dev --ip 127.0.0.1 --port 8787 --var "HOSTS:$(jq -c . test/hosts.json)" \
  --var "USB_TOKEN_SHA256:$(printf %s "$usb_token" | sha256sum | cut -d' ' -f1)" \
  --var DEPLOY_TOKEN:deploy-test-token --var "RECOVERY_SSH_KEY:$(cat "$work/recovery.pub")" \
  --var PUBLIC_URL:http://10.0.2.2:8787 --var FAKE_TAILSCALE:1 > "$work/worker.log" 2>&1 &
until api open -X POST; do sleep 1; done
tail -f "$work/worker.log" | grep --line-buffered -v '^\s*$' &

mkdir -p "$work/build/src"
cp build-iso.sh "$work/build/"
cat test/console.sh src/select-disk.sh > "$work/build/src/select-disk.sh"
(umask 077; USB_TOKEN=$usb_token "$work/build/build-iso.sh" "$work/enroll.iso" http://10.0.2.2:8787/answer)

console_wait() {
  local serial=$1/serial expected=$2 pid
  pid=$(cat "$1/pid")
  echo "Waiting for $1 console: $expected"
  until grep -aFq "iso-test:$expected" "$serial"; do
    kill -0 "$pid"
    if grep -aFq 'iso-test:failed' "$serial" || (( $(date +%s) - $(stat -c %Y "$serial") >= 300 )); then
      echo "Console failed or stalled waiting for $expected" >&2
      tail -c 512 "$serial" >&2
      return 1
    fi
    sleep 1
  done
}

console() {
  local vm=$work/$1 expected=cancelled
  if [[ -n $2 ]]; then expected=accepted; fi
  console_wait "$vm" prompt
  echo "Sending keyboard input for $expected"
  python3 - "$vm/qmp" "$2" <<'PY'
import json, socket, sys
with socket.socket(socket.AF_UNIX) as monitor:
    monitor.settimeout(300)
    monitor.connect(sys.argv[1])
    stream = monitor.makefile('rb')
    def execute(command, **args):
        monitor.sendall(json.dumps(dict(execute=command, arguments=args)).encode() + b'\n')
        while 'event' in (reply := json.loads(stream.readline())):
            pass
        if 'return' not in reply:
            raise RuntimeError(reply)
    assert 'QMP' in json.loads(stream.readline())
    execute('qmp_capabilities')
    execute('input-send-event', events=[
        dict(type='key', data=dict(down=down, key=dict(type='qcode', data=key)))
        for key in [*sys.argv[2], 'ret'] for down in (True, False)
    ])
PY
  console_wait "$vm" "$expected"
}

boot() {
  local vm=$work/$1 lease=${4:-10.0.2.15}
  if [[ ! -d $vm ]]; then
    mkdir -p "$vm"
    truncate -s 32G "$vm/large.raw"
    truncate -s 16G "$vm/tie-nvme.raw" "$vm/tie-sata.raw"
    truncate -s 4G "$vm/usb-data.raw"
    for disk in "$vm"/*.raw; do printf %s "$marker" | dd of="$disk" conv=notrunc status=none; done
    truncate -s 18G "$vm/blank.raw"
    mkdir "$vm/existing"
    echo before-install > "$vm/existing/original"
    truncate -s 12G "$vm/managed.raw"
    mkfs.ext4 -q -L homelab-data -d "$vm/existing" "$vm/managed.raw"
    cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$vm/vars.fd"
  fi
  local extra=()
  if [[ $# == 4 ]]; then
    truncate -s 1G "$vm/new.raw"
    extra=(-drive "if=virtio,format=raw,file=$vm/new.raw")
  fi
  : > "$vm/serial"
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 2 -m 3G -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$vm/vars.fd" \
    "${extra[@]}" -drive if=virtio,format=raw,file="$vm/blank.raw" \
    -drive if=virtio,format=raw,file="$vm/managed.raw" \
    -drive if=none,id=large,format=raw,file="$vm/large.raw" -device nvme,drive=large,serial=LARGE \
    -drive if=none,id=small,format=raw,file="$vm/tie-nvme.raw" -device nvme,drive=small,serial=TIE-NVME \
    -device ahci,id=ahci -drive if=none,id=sata,format=raw,file="$vm/tie-sata.raw" -device ide-hd,drive=sata,bus=ahci.0,serial=TIE-SATA \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/enroll.iso" -device usb-storage,drive=usb \
    -drive if=none,id=usb-data,format=raw,file="$vm/usb-data.raw" -device usb-storage,drive=usb-data \
    -netdev user,id=net,dhcpstart="$lease",hostfwd=tcp:127.0.0.1:"$2"-"$lease":22 \
    -device virtio-net-pci,netdev=net,mac="$3",romfile= \
    -serial file:"$vm/serial" -qmp unix:"$vm/qmp",server,nowait \
    -monitor unix:"$vm/monitor",server,nowait > "$vm/qemu.log" 2>&1 &
  echo $! > "$vm/pid"
}
boot enroll-test 2221 52:54:00:00:00:11
console enroll-test ''
kill "$(cat "$work/enroll-test/pid")"
wait "$(cat "$work/enroll-test/pid")" || true
api hosts | jq -e '.hosts == {}'
for disk in "$work/enroll-test"/{large,tie-nvme,tie-sata,usb-data}.raw; do test "$(head -c ${#marker} "$disk")" = "$marker"; done
echo 'PASS: cancelled before claiming a generation or overwriting disk markers'
boot enroll-test 2221 52:54:00:00:00:11
console enroll-test 123456
echo '::group::Discover a machine with no predeclared hardware identifiers'
until api hosts | jq -e '.hosts["enroll-test"].macs == ["52:54:00:00:00:11"]' >/dev/null; do sleep 5; done
echo 'PASS: enroll-test claimed using automatically reported NIC identity'
echo '::endgroup::'

boot unreserved 2220 52:54:00:00:00:10
console unreserved 123456
echo '::group::Refuse a second machine after the reservation is consumed'
until grep -q 'refused new machine: 0 pending names' "$work/worker.log"; do sleep 5; done
for disk in "$work/unreserved"/{large,tie-nvme,tie-sata,usb-data}.raw; do test "$(head -c ${#marker} "$disk")" = "$marker"; done
kill "$(cat "$work/unreserved/pid")"
echo '::endgroup::'

echo '::group::Wait for enroll-test to install, boot from disk, and register'
until api hosts | jq -e '[.hosts[] | select(.host_keys)] | length == 1' >/dev/null; do sleep 10; done
api export > "$work/records.json"
echo '::endgroup::'

known_hosts() {
  jq -r --arg n "$1" --arg p "$2" '.["host:" + $n].host_keys | split("\n")[] | select(. != "")
    | "[127.0.0.1]:\($p) " + (split(" ")[0:2] | join(" "))' "$work/records.json"
}
on() {
  ssh -i "$work/recovery" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$2" \
    -p "$1" root@127.0.0.1 "${@:3}"
}
vm=$work/enroll-test
echo '::group::Verify disk choice, preserved data, and host identity'
known_hosts enroll-test 2221 > "$vm/known_hosts"
ssh-keygen -q -t ed25519 -N '' -f "$work/impostor"
printf '[127.0.0.1]:2221 %s\n' "$(cat "$work/impostor.pub")" > "$vm/wrong_known_hosts"
if on 2221 "$vm/wrong_known_hosts" true 2> "$vm/ssh.err"; then echo 'SSH accepted an impostor key'; exit 1; fi
grep 'Host key verification failed' "$vm/ssh.err"
# shellcheck disable=SC2016
selected=$(on 2221 "$vm/known_hosts" 'lsblk -dno SERIAL "/dev/$(lsblk -dno PKNAME "$(pvs --noheadings -o pv_name | tr -d " ")")"')
case $selected in TIE-NVME) chosen=tie-nvme;; TIE-SATA) chosen=tie-sata;; *) echo "Wrong disk: $selected"; exit 1;; esac
for disk in large tie-nvme tie-sata usb-data; do
  if [[ $disk == "$chosen" ]]; then
    test "$(head -c ${#marker} "$vm/$disk.raw")" != "$marker"
  else
    test "$(head -c ${#marker} "$vm/$disk.raw")" = "$marker"
  fi
done
# shellcheck disable=SC2016
on 2221 "$vm/known_hosts" 'test "$(od -An -j4 -N1 -tu1 /sys/firmware/efi/efivars/SecureBoot-* | tr -d " ")" = 1'
echo "PASS: $selected selected; other disks preserved; Secure Boot enabled"
echo 'Waiting for DHCP setup before interrupting enrollment'
until on 2221 "$vm/known_hosts" test -f /var/lib/homelab-enroll/network-ready; do
  on 2221 "$vm/known_hosts" 'journalctl -b -u homelab-enroll --since "6 seconds ago" --no-pager -q' || true
  sleep 5
done
on 2221 "$vm/known_hosts" 'grep "^iface vmbr0 inet dhcp" /etc/network/interfaces'
check_key() {
  until on 2221 "$vm/known_hosts" test -s /var/lib/homelab-enroll/authkey; do sleep 1; done
  test "$(on 2221 "$vm/known_hosts" cat /var/lib/homelab-enroll/authkey)" = \
    "$(jq -r '.["host:enroll-test"].authkey' "$work/records.json")"
}
check_key
on 2221 "$vm/known_hosts" "! grep -rqsF $usb_token /etc /root /usr/local /var/lib /var/log"
if ssh -o BatchMode=yes -o IdentitiesOnly=yes -i "$work/impostor" -o UserKnownHostsFile="$vm/known_hosts" \
  -p 2221 root@127.0.0.1 true 2> "$vm/ssh.err"; then exit 1; fi
grep 'Permission denied' "$vm/ssh.err"
on 2221 "$vm/known_hosts" 'set -e
  systemctl stop homelab-enroll
  rm /var/lib/homelab-enroll/authkey
  iptables -I OUTPUT -p tcp --dport 8787 -j REJECT
  systemctl start --no-block homelab-enroll
  until [ "$(systemctl show -p SubState --value homelab-enroll)" = auto-restart ]; do sleep 1; done
  test "$(systemctl show -p ExecMainStatus --value homelab-enroll)" = 7
  iptables -D OUTPUT -p tcp --dport 8787 -j REJECT'
check_key
echo 'PASS: systemd recovered the same key when the Worker became reachable'
storage() { on 2221 "$vm/known_hosts" bash -s < ../proxmox/storage.sh; }
storage
on 2221 "$vm/known_hosts" 'set -e
  test "$(grep -c "^dir: data-" /etc/pve/storage.cfg)" = 2
  grep -Fx before-install /mnt/pve/data-*/original
  for path in /mnt/pve/data-*; do
    test -e "$path/original" || echo persistent > "$path/marker"
  done'
on 2221 "$vm/known_hosts" poweroff || true
wait "$(cat "$vm/pid")"
boot enroll-test 2221 52:54:00:00:00:11 10.0.2.45
echo 'Waiting for recovery SSH at the new lease 10.0.2.45'
until on 2221 "$vm/known_hosts" true; do kill -0 "$(cat "$vm/pid")"; sleep 5; done
on 2221 "$vm/known_hosts" 'set -e
  ip -4 addr show vmbr0 | grep "inet 10.0.2.45/"
  getent ahostsv4 enroll-test.skaria.cloud | grep "^10.0.2.45 "
  until systemctl is-active --quiet pveproxy; do sleep 1; done
  curl -fsS --cacert /etc/pve/pve-root-ca.pem https://enroll-test.skaria.cloud:8006/ >/dev/null'
check_key
echo 'PASS: SSH identity, node name and Proxmox HTTPS survived a new DHCP lease'
on 2221 "$vm/known_hosts" 'grep -Fx persistent /mnt/pve/data-*/marker'
storage
storage
on 2221 "$vm/known_hosts" 'set -e
  test "$(grep -c "^UUID=.* /mnt/pve/data-" /etc/fstab)" = 3
  test "$(pvesm status | grep -c "^data-.*[[:space:]]active[[:space:]]")" = 3
  grep -Fx before-install /mnt/pve/data-*/original
  grep -Fx persistent /mnt/pve/data-*/marker'
for disk in large tie-nvme tie-sata usb-data; do
  [[ $disk == "$chosen" ]] || test "$(head -c ${#marker} "$vm/$disk.raw")" = "$marker"
done
echo 'PASS: blank disks added once, existing data preserved across device reordering'
target=$(sed 's|^answer=.*|answer=\x27filter.DEVNAME = "__OS_DISK__"\x27|' src/select-disk.sh |
  on 2221 "$vm/known_hosts" sh -s | cut -d'"' -f2)
test "$(on 2221 "$vm/known_hosts" lsblk -dno SERIAL "$target")" = "$selected"
if grep 'refused enroll-test' "$work/worker.log"; then exit 1; fi
echo '::endgroup::'
