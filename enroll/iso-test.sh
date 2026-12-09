#!/usr/bin/env bash
# Boot the real installer image in QEMU/UEFI against the local Worker. Two approved hosts
# install onto their declared NVMe disk next to a SATA data disk; an unknown host is
# refused. Installed hosts boot from disk with the image still attached.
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

USB_TOKEN=$usb_token ./build-iso.sh "$work/enroll.iso" http://10.0.2.2:8787/answer

boot() { # name serial os-disk-serial ssh-port
  local vm=$work/$1
  mkdir -p "$vm"
  truncate -s 16G "$vm/os.raw"
  truncate -s 1G "$vm/data.raw"
  printf %s "$marker" | dd of="$vm/data.raw" conv=notrunc status=none
  cp /usr/share/OVMF/OVMF_VARS_4M.fd "$vm/vars.fd"
  qemu-system-x86_64 -machine q35,accel=kvm -cpu host -smp 2 -m 3G -display none \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd \
    -drive if=pflash,format=raw,file="$vm/vars.fd" -smbios "type=1,serial=$2" \
    -device ahci,id=ahci -drive if=none,id=data,format=raw,file="$vm/data.raw" -device ide-hd,drive=data,bus=ahci.0 \
    -drive if=none,id=os,format=raw,file="$vm/os.raw" -device nvme,drive=os,serial="$3" \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/enroll.iso" -device usb-storage,drive=usb \
    -netdev user,id=net,hostfwd=tcp:127.0.0.1:"$4"-:22 -device virtio-net-pci,netdev=net,romfile= \
    -monitor unix:"$vm/monitor",server,nowait > "$vm/qemu.log" 2>&1 &
}
boot unknown HOMELAB-TEST-X UNKNOWN-OS 2220
boot alpha HOMELAB-TEST-A ALPHA-OS 2221
boot beta HOMELAB-TEST-B BETA-OS 2222

echo '::group::Refuse an unknown identity without touching its disks'
until grep -q 'refused unknown identity HOMELAB-TEST-X' "$work/worker.log"; do sleep 5; done
cmp -n 16M "$work/unknown/os.raw" /dev/zero
pkill -f HOMELAB-TEST-X
echo '::endgroup::'

echo '::group::Wait for both hosts to install, boot from disk, and register'
until api hosts | jq -e '[.hosts[] | select(.host_keys)] | length == 2' >/dev/null; do sleep 10; done
api export > "$work/records.json"
echo '::endgroup::'

known_hosts() { # serial port
  jq -r --arg s "$1" --arg p "$2" '.["host:" + $s].host_keys | split("\n")[] | select(. != "")
    | "[127.0.0.1]:\($p) " + (split(" ")[0:2] | join(" "))' "$work/records.json"
}
on() { # port known_hosts command...
  ssh -i "$work/recovery" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$2" \
    -p "$1" root@127.0.0.1 "${@:3}"
}
check() { # name serial os-disk-serial port other-serial
  local vm=$work/$1
  echo "::group::Check $1"
  known_hosts "$2" "$4" > "$vm/known_hosts"
  known_hosts "$5" "$4" > "$vm/wrong_known_hosts"
  ! on "$4" "$vm/wrong_known_hosts" true 2> "$vm/ssh.err"
  grep 'Host key verification failed' "$vm/ssh.err"
  # Installed onto the declared NVMe disk; the SATA data disk keeps its contents.
  test "$(on "$4" "$vm/known_hosts" 'lsblk -dno SERIAL "/dev/$(lsblk -dno PKNAME "$(pvs --noheadings -o pv_name | tr -d " ")")"')" = "$3"
  test "$(head -c ${#marker} "$vm/data.raw")" = "$marker"
  # The host received its Tailscale key; the reusable USB credential stayed off the disk.
  test "$(on "$4" "$vm/known_hosts" cat /var/lib/homelab-enroll/authkey)" = \
    "$(jq -r --arg s "$2" '.["host:" + $s].authkey' "$work/records.json")"
  on "$4" "$vm/known_hosts" "! grep -rqsF $usb_token /etc /root /usr/local /var/lib /var/log"
  # Enrollment resumes after a reboot, and the attached image does not reinstall.
  boot_id=$(on "$4" "$vm/known_hosts" cat /proc/sys/kernel/random/boot_id)
  on "$4" "$vm/known_hosts" reboot || true
  until on "$4" "$vm/known_hosts" "! grep -qx $boot_id /proc/sys/kernel/random/boot_id &&
    journalctl -b -u homelab-enroll | grep -q 'Starting homelab-enroll'" 2>/dev/null; do sleep 5; done
  if grep "refused $1" "$work/worker.log"; then exit 1; fi
  echo '::endgroup::'
}
check alpha HOMELAB-TEST-A ALPHA-OS 2221 HOMELAB-TEST-B
check beta HOMELAB-TEST-B BETA-OS 2222 HOMELAB-TEST-A
