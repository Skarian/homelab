#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../enroll"
work=${RUNNER_TEMP:-/tmp}/homelab-iso
mkdir -p "$work"
marker=homelab-data-disk-marker
seed=$(openssl rand 20 | base32)
echo "::add-mask::$seed"
api() { curl -fsS -H 'Authorization: Bearer deploy-test-token' "http://127.0.0.1:$port/$1" "${@:2}"; }

ssh-keygen -q -t ed25519 -N '' -C recovery -f "$work/recovery"
worker() {
  local generation=$1
  (umask 077; openssl rand -hex 16 > "$work/root-$generation")
  local roots
  roots=$(openssl passwd -6 -stdin < "$work/root-$generation" |
    jq -Rc --argjson generation "$generation" '{"enroll-test": {generation: $generation, hash: .}}')
  jq -r '.["enroll-test"].hash' <<<"$roots" | sha256sum > "$work/verifier-$generation"
  echo "::add-mask::$(jq -r '.["enroll-test"].hash' <<<"$roots")"
  port=$((8785 + 2 * generation))
  local public=${2:-http://10.0.2.2:$port}
  npx wrangler dev --ip 127.0.0.1 --port "$port" --inspector-port "$((9229 + generation))" \
    --persist-to "$work/state-$generation" --var "HOSTS:$(jq -c --argjson g "$generation" '.["enroll-test"].generation=$g' test/hosts.json)" \
    --var "INSTALL_TOTP:$seed" --var DOMAIN:lab.test --var "ROOT_HASHES:$roots" \
    --var DEPLOY_TOKEN:deploy-test-token --var "RECOVERY_SSH_KEY:$(cat "$work/recovery.pub")" \
    --var "PUBLIC_URL:$public" --var FAKE_TAILSCALE:1 --var FAKE_GITHUB:1 >> "$work/worker.log" 2>&1 &
  local pid=$!
  until api hosts >/dev/null; do kill -0 "$pid" || { tail "$work/worker.log"; exit 1; }; sleep 1; done
}
# The first install cannot download its first-boot script, so Proxmox stops
# after the generation is used and before it replaces the disk.
worker 1 http://10.0.2.2:9
api import -d '{}'
tail -f "$work/worker.log" | grep --line-buffered -v '^\s*$' &

source ../tests/installer/qemu.sh
prepare_test_installer
cert=$work/build/src/test-ca.pem
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$work/key.pem" -out "$cert" \
  -subj /CN=installer-test -addext subjectAltName=DNS:enroll.lab.test
# Route the typed host over QEMU user networking, retaining TLS hostname checks.
sed -i 's| -qsS --proto | -qsS --connect-to enroll.lab.test:443:10.0.2.2:8788 --proto |' "$work/build/src/authorize.sh"
grep -q -- '--connect-to' "$work/build/src/authorize.sh"
route() {
  if [[ -n ${proxy:-} ]]; then kill "$proxy"; wait "$proxy" || true; fi
  socat "OPENSSL-LISTEN:8788,bind=127.0.0.1,reuseaddr,fork,cert=$cert,key=$work/key.pem,verify=0" "TCP:127.0.0.1:$port" &
  proxy=$!
}
route
(umask 077; "$work/build/build-iso.sh" "$work/enroll.iso" --fixture)

boot() {
  local vm=$work/$1 lease=${4:-10.0.2.15}
  if [[ ! -d $vm ]]; then
    mkdir -p "$vm"
    truncate -s 32G "$vm/large.raw"
    truncate -s 16G "$vm/tie-sata.raw"
    truncate -s 4G "$vm/usb-data.raw"
    for disk in "$vm"/*.raw; do printf %s "$marker" | dd of="$disk" conv=notrunc status=none; done
    truncate -s 16G "$vm/tie-nvme.raw"
    truncate -s 2G "$vm/pool.raw"
    printf X | dd of="$vm/pool.raw" bs=1 seek=$((2*1024*1024*1024-1)) conv=notrunc status=none
    truncate -s 18G "$vm/blank.raw"
    mkdir "$vm/existing"
    echo before-install > "$vm/existing/original"
    truncate -s 12G "$vm/managed.raw"
    mkfs.ext4 -q -L homelab-data -d "$vm/existing" "$vm/managed.raw"
    cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$vm/vars.fd"
  fi
  local extra=() usb=
  if (( $# >= 4 )); then
    if [[ ! -f "$vm/new.raw" ]]; then truncate -s 6G "$vm/new.raw" "$vm/third.raw"; fi
    extra=(-drive "if=virtio,format=raw,file=$vm/new.raw" -drive "if=virtio,format=raw,file=$vm/third.raw")
  fi
  if [[ ${5:-} == reinstall ]]; then
    cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$vm/vars.fd"
    extra+=(-no-reboot)
    usb=,bootindex=1
  fi
  : > "$vm/serial"
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 2 -m 3G -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$vm/vars.fd" \
    "${extra[@]}" -drive if=virtio,format=raw,file="$vm/blank.raw" \
    -drive if=virtio,format=raw,file="$vm/managed.raw" \
    -drive if=none,id=pool,format=raw,file="$vm/pool.raw" -device virtio-blk-pci,drive=pool,serial=trial-pool \
    -drive if=none,id=large,format=raw,file="$vm/large.raw" -device nvme,drive=large,serial=LARGE \
    -drive if=none,id=small,format=raw,file="$vm/tie-nvme.raw" -device nvme,drive=small,serial=TIE-NVME \
    -device ahci,id=ahci -drive if=none,id=sata,format=raw,file="$vm/tie-sata.raw" -device ide-hd,drive=sata,bus=ahci.0,serial=TIE-SATA \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/enroll.iso" -device "usb-storage,drive=usb$usb" \
    -drive if=none,id=usb-data,format=raw,file="$vm/usb-data.raw" -device usb-storage,drive=usb-data \
    -netdev user,id=net,dhcpstart="$lease",hostfwd=tcp:127.0.0.1:"$2"-"$lease":22 \
    -device virtio-net-pci,netdev=net,mac="$3",romfile= \
    -serial file:"$vm/serial" -qmp unix:"$vm/qmp",server,nowait \
    -monitor unix:"$vm/monitor",server,nowait > "$vm/qemu.log" 2>&1 &
  echo $! > "$vm/pid"
}
boot enroll-test 2221 52:54:00:00:00:11
console_wait "$work/enroll-test" 'Lab domain'
send_keys enroll-test bad..name 'Invalid address'
send_keys enroll-test typo.test 'https://enroll.typo.test'
send_keys enroll-test no 'Lab domain'
enter_address enroll-test lab.test enroll.lab.test 'Waiting for enrollment authorization'
api open -X POST
console_wait "$work/enroll-test" 'Installer code'
send_keys enroll-test '' Cancelled
kill "$(cat "$work/enroll-test/pid")"
wait "$(cat "$work/enroll-test/pid")" || true
api hosts | jq -e '.hosts == {}'
for disk in "$work/enroll-test"/{large,tie-sata,usb-data}.raw; do test "$(head -c ${#marker} "$disk")" = "$marker"; done
cmp -s -n $((16*1024*1024*1024)) "$work/enroll-test/tie-nvme.raw" /dev/zero
echo 'PASS: cancelled before claiming a generation or overwriting disk markers'
# Select an old exported filesystem on purpose, even with a fresh spare present.
mkfs.ext4 -q -L exported-old "$work/enroll-test/tie-nvme.raw"
boot enroll-test 2221 52:54:00:00:00:11
enter_address enroll-test enroll.lab.test enroll.lab.test 'Installer code'
invalid=$(node --input-type=module -e '
  import { TOTP } from "otpauth"
  const otp = new TOTP({secret:process.argv[1]})
  let token = "000000"
  while (otp.validate({token, window: 10}) !== null) token = String(Number(token) + 1).padStart(6, "0")
  console.log(token)' "$seed")
send_keys enroll-test "$invalid" 'Invalid or used code'
api hosts | jq -e '.hosts == {}'
echo 'PASS: invalid code did not claim the host'
send_keys enroll-test reuse 'Type the device name'
old_disk=$(awk '/iso-test:Reuse candidate / {disk=$NF} /ID_SERIAL=.*TIE-NVME/ {print disk; exit}' "$work/enroll-test/serial" | tr -d '\r')
[[ $old_disk =~ ^nvme[0-9]+n[0-9]+$ ]]
send_keys enroll-test "$old_disk" 'Installer code'
grep -F "Selected /dev/$old_disk for complete replacement" "$work/enroll-test/serial"
enter_code enroll-test
grep -F 'Host enroll-test, generation 1' "$work/enroll-test/serial"
grep -F '16384 MiB' "$work/enroll-test/serial"
api hosts | jq -e '.hosts == {}'
send_keys enroll-test erase Authorized
until api hosts | jq -e '.hosts["enroll-test"] | .phase == "installer" and .retry.phase == "installer"' >/dev/null; do
  kill -0 "$(cat "$work/enroll-test/pid")"
  sleep 5
done
api diagnostics | jq -e '.events[] | select(.action == "Proxmox installer") | .message | contains("first-boot")'
echo 'PASS: a failed Proxmox install reached the private lab history'
kill "$(cat "$work/enroll-test/pid")"
wait "$(cat "$work/enroll-test/pid")" || true
test "$(blkid -p -s LABEL -o value "$work/enroll-test/tie-nvme.raw")" = exported-old
boot enroll-test 2221 52:54:00:00:00:11
enter_address enroll-test lab.test enroll.lab.test 'This install generation was already used'
api diagnostics | jq -e '[.events[] | select(.action == "Start another install" and .host == "enroll-test")] | length == 1'
api export > "$work/previous.json"
worker 2
api import --data-binary "@$work/previous.json"
api open -X POST
route
console_wait "$work/enroll-test" 'Installer code'
enter_code enroll-test 'Type the device name'
grep -F 'Host enroll-test, generation 2' "$work/enroll-test/serial"
grep -F 'TIE-NVME' "$work/enroll-test/serial"
old_disk=$(grep -ao '/dev/nvme[0-9]*n1 (16384 MiB)' "$work/enroll-test/serial" | tail -1 | sed 's|/dev/||; s| .*||')
send_keys enroll-test "$old_disk" 'Type erase'
send_keys enroll-test erase Authorized
until api hosts | jq -e '.hosts["enroll-test"] | .state == "answered" and .phase == "installer"' >/dev/null; do kill -0 "$(cat "$work/enroll-test/pid")"; sleep 2; done
echo 'PASS: an interrupted reuse was explained, retried on the same disk and reported its progress'
echo '::group::Discover a machine with no predeclared hardware identifiers'
api hosts | jq -e '.hosts["enroll-test"].macs == ["52:54:00:00:00:11"]'
echo 'PASS: enroll-test claimed using automatically reported NIC identity'
echo '::endgroup::'

boot unreserved 2220 52:54:00:00:00:10
enter_address unreserved lab.test enroll.lab.test 'No eligible install'
echo '::group::Refuse a second machine after the reservation is consumed'
until grep -q 'refused new machine: 0 pending names' "$work/worker.log"; do kill -0 "$(cat "$work/unreserved/pid")"; sleep 5; done
for disk in "$work/unreserved"/{large,tie-sata,usb-data}.raw; do test "$(head -c ${#marker} "$disk")" = "$marker"; done
kill "$(cat "$work/unreserved/pid")"
echo '::endgroup::'

echo '::group::Wait for enroll-test to install, boot from disk, and register'
until api hosts | jq -e '[.hosts[] | select(.host_keys)] | length == 1' >/dev/null; do kill -0 "$(cat "$work/enroll-test/pid")"; sleep 10; done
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
check_recovery() {
  on 2221 "$vm/known_hosts" 'getent shadow root | cut -d: -f2 | sha256sum' | cmp - "$work/verifier-$1"
  on 2221 "$vm/known_hosts" 'cat > /run/check-recovery.py' < ../tests/installer/recovery.py
  on 2221 "$vm/known_hosts" python3 /run/check-recovery.py enroll-test.lab.test < "$work/root-$1"
}
echo '::group::Verify disk choice, preserved data, and host identity'
known_hosts enroll-test 2221 > "$vm/known_hosts"
ssh-keygen -q -t ed25519 -N '' -f "$work/impostor"
printf '[127.0.0.1]:2221 %s\n' "$(cat "$work/impostor.pub")" > "$vm/wrong_known_hosts"
if on 2221 "$vm/wrong_known_hosts" true 2> "$vm/ssh.err"; then echo 'SSH accepted an impostor key'; exit 1; fi
grep 'Host key verification failed' "$vm/ssh.err"
# shellcheck disable=SC2016
selected=$(on 2221 "$vm/known_hosts" 'lsblk -dno SERIAL "/dev/$(lsblk -dno PKNAME "$(pvs --noheadings -o pv_name | tr -d " ")")"')
test "$selected" = TIE-NVME
for disk in large tie-sata usb-data; do
  test "$(head -c ${#marker} "$vm/$disk.raw")" = "$marker"
done
test "$(tail -c 1 "$vm/pool.raw")" = X
on 2221 "$vm/known_hosts" 'set -e
  disk=/dev/disk/by-id/virtio-trial-pool
  test "$(blockdev --getsize64 "$disk")" = 2147483648
  vgcreate trial-pool "$disk"
  lvcreate --type thin-pool -L 512M -n guests trial-pool'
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
if ssh -o BatchMode=yes -o IdentitiesOnly=yes -i "$work/impostor" -o UserKnownHostsFile="$vm/known_hosts" \
  -p 2221 root@127.0.0.1 true 2> "$vm/ssh.err"; then exit 1; fi
grep 'Permission denied' "$vm/ssh.err"
on 2221 "$vm/known_hosts" 'set -e
  systemctl stop homelab-enroll
  rm /var/lib/homelab-enroll/authkey
  iptables -I OUTPUT -p tcp --dport '"$port"' -j REJECT
  systemctl start --no-block homelab-enroll
  until [ "$(systemctl show -p SubState --value homelab-enroll)" = auto-restart ]; do sleep 1; done
  test "$(systemctl show -p ExecMainStatus --value homelab-enroll)" = 7
  iptables -D OUTPUT -p tcp --dport '"$port"' -j REJECT'
check_key
echo 'PASS: systemd recovered the same key when the Worker became reachable'
check_recovery 2
on 2221 "$vm/known_hosts" 'set -eu
  cat > /run/trial-storage
  bash /run/trial-storage --existing
  ! grep -q "^lvmthin: homelab$" /etc/pve/storage.cfg || exit 1
  grep -Fx before-install /mnt/pve/data-*/original
  flock /run/homelab-storage.lock bash /run/trial-storage --existing && exit 1
  test "$?" = 75' < ../proxmox/storage.sh
echo 'PASS: fast bootstrap reattached existing data without claiming spares or waiting for another scan'
storage() { on 2221 "$vm/known_hosts" 'cat > /run/trial-storage && bash /run/trial-storage' < ../proxmox/storage.sh; }
pool_sizes() { on 2221 "$vm/known_hosts" lvs --noheadings --units b --nosuffix -o lv_size,lv_metadata_size,chunk_size homelab/guests; }
storage
before=$(pool_sizes)
echo "Pool data, metadata and chunk size in bytes before growth: $before"
on 2221 "$vm/known_hosts" 'set -e
  test "$(grep -c "^dir: data-" /etc/pve/storage.cfg)" = 1
  grep -Fx before-install /mnt/pve/data-*/original
  test "$(vgs --noheadings -o pv_count homelab | xargs)" = 1
  pvesm alloc homelab 8899 vm-8899-disk-0 1G
  volume=$(pvesm path homelab:vm-8899-disk-0)
  mkfs.ext4 -q "$volume"
  mkdir /mnt/trial
  mount "$volume" /mnt/trial
  echo persistent > /mnt/trial/marker
  umount /mnt/trial'
on 2221 "$vm/known_hosts" poweroff || true
wait "$(cat "$vm/pid")"
boot enroll-test 2221 52:54:00:00:00:11 10.0.2.45
echo 'Waiting for recovery SSH at the new lease 10.0.2.45'
until on 2221 "$vm/known_hosts" true; do kill -0 "$(cat "$vm/pid")"; sleep 5; done
on 2221 "$vm/known_hosts" 'set -e
  ip -4 addr show vmbr0 | grep "inet 10.0.2.45/"
  getent ahostsv4 enroll-test.lab.test | grep "^10.0.2.45 "
  until systemctl is-active --quiet pveproxy; do sleep 1; done
  curl -fsS --cacert /etc/pve/pve-root-ca.pem https://enroll-test.lab.test:8006/ >/dev/null'
check_key
echo 'PASS: SSH identity, node name and Proxmox HTTPS survived a new DHCP lease'
storage
after=$(pool_sizes)
echo "Pool data, metadata and chunk size in bytes after growth: $after"
read -r old_data old_meta old_chunk <<< "$before"
read -r data meta chunk <<< "$after"
(( data > old_data && data > 22*1024*1024*1024 && meta >= old_meta && old_meta > 0 && chunk == old_chunk ))
storage | tee "$vm/repeat"
if grep -Eq 'Added |Extended ' "$vm/repeat"; then exit 1; fi
test "$(pool_sizes)" = "$after"
on 2221 "$vm/known_hosts" 'set -e
  test "$(grep -c "^UUID=.* /mnt/pve/data-" /etc/fstab)" = 1
  test "$(vgs --noheadings -o pv_count homelab | xargs)" = 3
  test "$(pvesm status | grep -c "^homelab[[:space:]].*active[[:space:]]")" = 1
  grep -Fx before-install /mnt/pve/data-*/original
  lvchange -ay -K homelab/vm-8899-disk-0
  volume=$(pvesm path homelab:vm-8899-disk-0)
  mount "$volume" /mnt/trial
  grep -Fx persistent /mnt/trial/marker
  lvextend -L 22G "$volume"
  resize2fs "$volume"
  test "$(findmnt -bno SIZE -M /mnt/trial)" -gt $((18*1024*1024*1024))
  grep -Fx persistent /mnt/trial/marker
  umount /mnt/trial'
for disk in large tie-sata usb-data; do
  test "$(head -c ${#marker} "$vm/$disk.raw")" = "$marker"
done
echo 'PASS: blank disks added once, existing data preserved across device reordering'
partition=$(jq -er '.["host:enroll-test"].os_partition' "$work/records.json")
[[ $partition =~ ^[a-f0-9-]{36}$ ]]
on 2221 "$vm/known_hosts" lvs trial-pool/guests
target=$(on 2221 "$vm/known_hosts" sh -s -- "$partition" < ../installer/src/select-disk.sh)
test "$(on 2221 "$vm/known_hosts" lsblk -dno SERIAL "/dev/${target%% *}")" = "$selected"
if on 2221 "$vm/known_hosts" sh -s -- 00000000-0000-0000-0000-000000000000 < ../installer/src/select-disk.sh; then exit 1; fi
echo 'PASS: reinstall requires the enrolled OS partition and excludes the smaller thin pool'
on 2221 "$vm/known_hosts" poweroff || true
wait "$(cat "$vm/pid")"
for generation in 3 4; do
  api export > "$work/previous.json"
  worker "$generation"
  api import --data-binary "@$work/previous.json"
  api open -X POST
  route
  boot enroll-test 2221 52:54:00:00:00:11 10.0.2.45 reinstall
  enter_address enroll-test lab.test enroll.lab.test 'Installer code'
  enter_code enroll-test
  grep -F "Host enroll-test, generation $generation" "$vm/serial"
  grep -F 'TIE-NVME' "$vm/serial"
  send_keys enroll-test erase Authorized
  wait "$(cat "$vm/pid")"
  api hosts | jq -e --argjson g "$generation" '.hosts["enroll-test"] | .state == "answered" and .generation == $g'
  current=$(sfdisk --json "$vm/tie-nvme.raw" | jq -er '.partitiontable.partitions[] | select(.type | ascii_downcase == "e6d6d379-f507-44c2-a23c-238f2a3df928") | .uuid | ascii_downcase')
  test "$partition" != "$current"
  partition=$current
  echo "PASS: generation $generation repartitioned only the confirmed system disk before registration"
done
boot enroll-test 2221 52:54:00:00:00:11 10.0.2.45
until api hosts | jq -e --arg id "$partition" '.hosts["enroll-test"].os_partition == $id' >/dev/null; do
  kill -0 "$(cat "$vm/pid")"
  sleep 5
done
api export > "$work/records.json"
known_hosts enroll-test 2221 > "$vm/known_hosts"
check_recovery 4
on 2221 "$vm/known_hosts" lvs trial-pool/guests
storage
on 2221 "$vm/known_hosts" 'set -e
  grep -Fx before-install /mnt/pve/data-*/original
  test "$(vgs --noheadings -o pv_count homelab | xargs)" = 3
  mkdir -p /mnt/trial
  lvchange -ay -K homelab/vm-8899-disk-0
  mount "$(pvesm path homelab:vm-8899-disk-0)" /mnt/trial
  grep -Fx persistent /mnt/trial/marker
  umount /mnt/trial'
for disk in large tie-sata usb-data; do
  test "$(head -c ${#marker} "$vm/$disk.raw")" = "$marker"
done
echo 'PASS: same-machine reinstall and interrupted first boot recovered without losing data'
if grep 'refused enroll-test: generation [2-4]' "$work/worker.log"; then exit 1; fi
echo '::endgroup::'
