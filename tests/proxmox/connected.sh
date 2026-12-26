#!/usr/bin/env bash
set -euo pipefail
repo=$PWD
fixture=$repo/tests/proxmox
source "$repo/proxmox/api-token.sh"
node() { ssh -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" "$@"; }
tokens_gone() { node pveum user token list terraform@pve --output-format json | jq -e 'length == 0'; }

connect() {
workdir=$RUNNER_TEMP/homelab-$1
export HOMELAB_WORKDIR=$workdir HOMELAB_NODE=$1-pve
export HOMELAB_SSH_CONFIG=$workdir/ssh_config HOMELAB_INVENTORY=$workdir/inventory.ini
export PVE_CA_FILE=$workdir/pve-root-ca.pem TF_DIR=$workdir/terraform
export PVE_VM_STORAGE=local-lvm TF_VAR_vm_datastore_id=local-lvm
mkdir -p "$workdir"
proxbase env "$1" --format json > "$workdir/proxbase.json"
export TF_VAR_pve_endpoint
TF_VAR_pve_endpoint=$(jq -r .endpoint "$workdir/proxbase.json")
}
connect trial

setup_node() {
proxbase ssh "$1" pve1 -- true
jq -r '"Host \(env.HOMELAB_NODE)\n  HostName 127.0.0.1\n  Port \(.nodes[0].sshPort)\n  User root\n  IdentityFile \(.sshKey)"' \
  "$workdir/proxbase.json" > "$HOMELAB_SSH_CONFIG"
cat >> "$HOMELAB_SSH_CONFIG" <<EOF
Host *
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ${XDG_DATA_HOME:-$HOME/.local/share}/proxbase/clusters/$1/run/known_hosts
EOF
cp "$(jq -r .caCert "$workdir/proxbase.json")" "$PVE_CA_FILE"
# local holds the separate stopped qcow2 VM in the inventory check.
node pvesm set local --content iso,vztmpl,backup,images,snippets
printf '[proxmox]\npve1 ansible_host=%s ansible_user=root\n' "$HOMELAB_NODE" > "$HOMELAB_INVENTORY"
mkdir "$TF_DIR"
cp "$repo"/terraform/{main.tf,provider.tf,versions.tf,.terraform.lock.hcl} "$TF_DIR/"
}

owner() {
  local name=$1
  shift
  ssh -F "$HOMELAB_SSH_CONFIG" -J "$HOMELAB_NODE" -i "$workdir/owner" -o BatchMode=yes \
    -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o HostKeyAlias="$name" \
    -o UserKnownHostsFile="$workdir/guest_known_hosts" "debian@$(node -n homelab-ip "$name")" "$@"
}

pin() {
  node qm guest exec "$2" --timeout 0 -- cloud-init status --wait --long |
    jq -e 'if .exitcode == 0 then true else error(."out-data" // ."err-data" // "cloud-init failed") end'
  node qm guest exec "$2" -- cat /etc/ssh/ssh_host_ed25519_key.pub |
    jq -er --arg name "$1" 'select(.exitcode == 0) | $name + " " + ."out-data"' >> "$workdir/guest_known_hosts"
}

check_tls() {
echo '::group::Reject an API certificate from an untrusted CA or for another name'
(
  pve_token "$HOMELAB_NODE"
  cd "$TF_DIR"
  ! SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt terraform plan -no-color 2> "$workdir/tls.err"
  grep 'certificate signed by unknown authority' "$workdir/tls.err"
  echo "127.0.0.1 impostor.invalid" | sudo tee -a /etc/hosts
  ! SSL_CERT_FILE=$workdir/ca-bundle.pem TF_VAR_pve_endpoint=${TF_VAR_pve_endpoint/127.0.0.1/impostor.invalid} \
    terraform plan -no-color 2> "$workdir/tls.err"
  grep 'certificate is valid for' "$workdir/tls.err"
)
echo '::endgroup::'
}

independent_vms() (
  echo 'Adopting the existing Delphi VM with an address-only Terraform move'
  # Build the same resource at the old address without shipping a legacy VM builder.
  sed 's/"workload"/"debian"/; s/\.workload :/.debian :/' \
    "$fixture/guests.tf" > "$TF_DIR/host.tf"
  echo 'locals { workloads = toset(["delphi"]) }' > "$TF_DIR/names.tf"
  # Pool.Allocate can create the pool even when provider readback is denied.
  echo 'resource "proxmox_virtual_environment_pool" "workloads" { pool_id = "trial-workloads" }' > "$TF_DIR/pool.tf"
  "$repo/deploy/node.sh"
  id=$(terraform -chdir="$TF_DIR" output -json workload_ids | jq -er .delphi)
  pin delphi "$id"
  owner delphi 'echo owner-data > marker; test ! -e /etc/cloud/cloud.cfg.d/99-homelab-ssh.cfg'
  identity() {
    node qm config "$id"
    owner delphi 'cat /proc/sys/kernel/random/boot_id /etc/machine-id /etc/ssh/ssh_host_ed25519_key.pub .ssh/authorized_keys marker'
  }
  identity > "$workdir/before"
  grep -Fx owner-data "$workdir/before"
  cp "$fixture/guests.tf" "$TF_DIR/host.tf"
  cat > "$TF_DIR/move.tf" <<'TF'
moved {
  from = proxmox_virtual_environment_vm.debian["delphi"]
  to   = proxmox_virtual_environment_vm.workload["delphi"]
}
TF
  "$repo/deploy/node.sh"
  jq -e --arg id "$id" '[.resource_changes[] | select(.type == "proxmox_virtual_environment_vm")] |
    length == 1 and (.[0] | .previous_address == "proxmox_virtual_environment_vm.debian[\"delphi\"]" and
      .address == "proxmox_virtual_environment_vm.workload[\"delphi\"]" and .change.actions == ["no-op"] and
      (.change.after.vm_id | tostring) == $id)' "$workdir/plan.json"
  jq -e 'any(.resource_changes[]; .address=="proxmox_virtual_environment_pool.workloads" and
    .change.after.pool_id=="trial-workloads" and .change.actions==["no-op"])' "$workdir/plan.json"
  identity | cmp "$workdir/before" -
  test ! -e "$workdir/guest-ssh-config"
  check_tls
  (source "$fixture/inspect-capacity.sh")
  tokens_gone
  node pvesh get /nodes/pve1/storage --output-format json |
    jq -e 'any(.[]; .storage == "homelab" and .type == "lvmthin" and .active == 1)'
  node pvs --noheadings --units b --nosuffix -o vg_name,pv_size |
    awk '$1=="homelab" { n++; if ($2 >= 20*1024^3) exit 1 } END { if (n != 3) exit 1 }'
  echo 'Adding experiments with a second NIC and its own cloud-init login'
  echo 'locals { workloads = toset(["delphi", "experiments"]) }' > "$TF_DIR/names.tf"
  "$repo/deploy/node.sh"
  jq -e '[.resource_changes[] | select(.change.actions != ["no-op"]) |
    [.address,.change.actions]] == [["proxmox_virtual_environment_vm.workload[\"experiments\"]",["create"]]]' "$workdir/plan.json"
  second=$(terraform -chdir="$TF_DIR" output -json workload_ids | jq -er .experiments)
  pin experiments "$second"
  node qm config "$second" | grep '^scsi0: homelab:'
  node qm config "$second" | grep -E '^net1: .*link_down=1'
  owner experiments 'test "$(id -un)" = debian && cat /etc/machine-id' > "$workdir/experiments-id"
  grep -Exq '[0-9a-f]{32}' "$workdir/experiments-id"
  if grep -Fxf "$workdir/experiments-id" "$workdir/before"; then exit 1; fi
  identity | cmp "$workdir/before" -
  owner experiments 'mkdir project && echo workload >project/marker && sync &&
    test "$(lsblk -dn -o TYPE | grep -cx disk)" = 1 &&
    test "$(findmnt -n -o TARGET -T project)" = /'
  echo 'Growing the one disk past the capacity of any member'
  owner experiments 'cat /proc/sys/kernel/random/boot_id' > "$workdir/experiments-boot"
  export TF_VAR_disk_size=24
  "$repo/deploy/node.sh"
  jq -e '[.resource_changes[] | select(.change.actions != ["no-op"]) |
    [.index,.change.actions,.change.before.disk[0].size,.change.after.disk[0].size]] ==
    [["experiments",["update"],20,24]]' "$workdir/plan.json"
  owner experiments 'sudo bash -se' <<'GUEST'
root=$(readlink -f "$(findmnt -n -o SOURCE /)")
test "$(lsblk -dn -o PKNAME "$root")" = sda
test "$(blockdev --getsize64 /dev/sda)" = $((24*1024*1024*1024))
growpart /dev/sda "$(cat "/sys/class/block/${root##*/}/partition")"
resize2fs "$root"
test "$(df --output=size -B1 / | tail -1)" -gt $((20*1024*1024*1024))
GUEST
  owner experiments 'grep -Fx workload project/marker'
  owner experiments 'cat /proc/sys/kernel/random/boot_id' | cmp "$workdir/experiments-boot" -
  echo 'Refusing an in-place shrink on the actual provider plan'
  if TF_VAR_disk_size=20 "$repo/deploy/node.sh" > "$workdir/shrink.log" 2>&1; then
    echo 'Unexpectedly accepted a disk shrink' >&2
    exit 1
  fi
  grep -F 'Only disk growth' "$workdir/shrink.log" || { tail -40 "$workdir/shrink.log"; exit 1; }
  jq -e 'any(.resource_changes[]; .index == "experiments" and .change.before.disk[0].size == 24 and
    .change.after.disk[0].size == 20)' "$workdir/plan.json"
  tokens_gone
  owner experiments 'test "$(sudo blockdev --getsize64 /dev/sda)" = $((24*1024*1024*1024)) && grep -Fx workload project/marker'
  identity | cmp "$workdir/before" -
  connections open
  echo 'Preserving a deliberate stop across a routine deployment'
  node qm shutdown "$second" --timeout 120
  bash "$repo/deploy/verify-vms.sh" --before pve1
  "$repo/deploy/node.sh" | tee "$workdir/update.log"
  grep -E '^pve1 +: .* changed=0 ' "$workdir/update.log"
  grep 'No changes. Your infrastructure matches the configuration.' "$workdir/update.log"
  jq -e 'all(.resource_changes[]; .change.actions == ["no-op"])' "$workdir/plan.json"
  node qm status "$second" | grep -Fx 'status: stopped'
  bash "$repo/deploy/verify-vms.sh" "$TF_DIR" pve1
  echo 'Refusing an online resize when the raw disk has an implicit I/O mode'
  node bash -se -- "$second" <<'NODE'
disk=$(qm config "$1" | sed -n 's/^scsi0: //p')
[[ "$disk" == homelab:*,aio=io_uring,* ]]
qm set "$1" --scsi0 "${disk/,aio=io_uring/}"
qm start "$1"
NODE
  export TF_VAR_disk_size=25
  if "$repo/deploy/node.sh" > "$workdir/implicit.log" 2>&1; then exit 1; fi
  grep -F "Stop VM $second before resizing" "$workdir/implicit.log" ||
    { tail -30 "$workdir/implicit.log"; exit 1; }
  node qm shutdown "$second" --timeout 120
  "$repo/deploy/node.sh"
  node qm status "$second" | grep -Fx 'status: stopped'
  node qm config "$second" | grep -E '^scsi0: .*aio=io_uring,.*size=25G(,|$)'
  identity | cmp "$workdir/before" -
  isolate_and_restart
  tokens_gone
  destroy
  rm "$TF_DIR"/{names,host,move,pool}.tf
)

deploy() {
setup_node trial
echo '::group::Reject a node presenting a different SSH host key'
ssh-keygen -q -t ed25519 -N '' -f "$workdir/impostor"
port=$(jq -r '.nodes[0].sshPort' "$workdir/proxbase.json")
echo "[127.0.0.1]:$port $(cut -d' ' -f1,2 "$workdir/impostor.pub")" > "$workdir/impostor_known_hosts"
! node -o UserKnownHostsFile="$workdir/impostor_known_hosts" true 2> "$workdir/ssh.err"
grep 'Host key verification failed' "$workdir/ssh.err"
echo '::endgroup::'

  ssh-keygen -q -t ed25519 -N '' -f "$workdir/owner"
  export TF_VAR_owner_key
  TF_VAR_owner_key=$(cat "$workdir/owner.pub")
  cp "$fixture/guests.tf" "$TF_DIR/host.tf"
  echo 'locals { workloads = toset([]) }' > "$TF_DIR/names.tf"
  "$repo/deploy/node.sh"
  terraform -chdir="$TF_DIR" output -json workload_ids | jq -e '. == {}'
  echo '::group::Refuse an oversized VM before apply'
  echo 'locals { workloads = toset(["oversize"]) }' > "$TF_DIR/names.tf"
  if TF_VAR_memory_mb=16384 TF_VAR_disk_size=256 \
      "$repo/deploy/node.sh" > "$workdir/oversize.log" 2>&1; then exit 1; fi
grep 'Insufficient capacity.*bytes of RAM.*bytes on local-lvm' "$workdir/oversize.log" ||
  { tail -30 "$workdir/oversize.log"; exit 1; }
node pvesh get /cluster/resources --type vm --output-format json | jq -e 'all(.[]; .vmid != 9001)'
terraform -chdir="$TF_DIR" state list > "$workdir/still-empty"
test ! -s "$workdir/still-empty"
tokens_gone
echo '::endgroup::'

independent_vms
}

connections() {
  local host peer
  host=$(node ip -4 -br addr show vmbr0 | awk '{print $3}' | cut -d/ -f1)
  peer=$(node homelab-ip delphi)
  owner experiments python3 - "$host" "$peer" "$1" <<'PY'
import errno, socket, sys
host, peer, mode = sys.argv[1:]
expected = (0,) if mode == 'open' else (errno.EAGAIN, errno.ETIMEDOUT)
blocked = [(host, 22), (host, 8006), (peer, 22)]
for addr in blocked:
    with socket.socket() as s:
        s.settimeout(3)
        result = s.connect_ex(addr)
        print(mode, addr, result)
        assert result in expected, (addr, result)
PY
}

isolate_and_restart() {
  node bash -se -- "$second" <<'NODE'
pvesh set /cluster/firewall/options --enable 1 --policy_in ACCEPT
host=$(ip -4 -br addr show vmbr0 | awk '{print $3}' | cut -d/ -f1)
cat > "/etc/pve/firewall/$1.fw" <<EOF
[OPTIONS]
enable: 1
dhcp: 1
macfilter: 1
policy_in: DROP
policy_out: DROP

[RULES]
IN ACCEPT -source $host -p tcp -dport 22
EOF
NODE
  echo 'Testing deliberate host reboot and guest onboot policies'
  local boot_id restarted ready_by name
  boot_id=$(node cat /proc/sys/kernel/random/boot_id)
  proxbase stop trial
  proxbase start trial
  ready_by=$((SECONDS+360))
  until restarted=$(node cat /proc/sys/kernel/random/boot_id); do
    (( SECONDS < ready_by )) || return 1
    sleep 3
  done
  test "$restarted" != "$boot_id"
  node 'systemctl is-system-running --wait; systemctl is-active pve-guests.service'
  for name in delphi experiments; do
    until owner "$name" 'systemctl is-active --quiet ssh'; do
      (( SECONDS < ready_by )) || { echo "$name did not resume" >&2; return 1; }
      sleep 4
    done
  done
  owner delphi 'grep -Fx owner-data marker'
  owner experiments 'grep -Fx workload project/marker && test "$(df --output=size -B1 / | tail -1)" -gt 21474836480 &&
    test "$(sudo blockdev --getsize64 /dev/sda)" = $((25*1024*1024*1024))'
  connections filtered || { node pve-firewall status; return 1; }
  echo 'Host reboot preserved data and pinned SSH. The guest firewall blocked management and peer SSH.'
}

ubuntu() (
  export TF_VAR_template_vm_id=9002 TF_VAR_owner_key
  ssh-keygen -q -t ed25519 -N '' -f "$workdir/ubuntu-key"
  TF_VAR_owner_key=$(cat "$workdir/ubuntu-key.pub")
  cp "$fixture/guests.tf" "$TF_DIR/host.tf"
  echo 'locals { workloads = toset(["ubuntu"]) }' > "$TF_DIR/names.tf"
  "$repo/deploy/node.sh"
  id=$(terraform -chdir="$TF_DIR" output -json workload_ids | jq -er .ubuntu)
  node qm cloudinit dump "$id" user > "$workdir/ubuntu-init"
  if grep -q '^user:' "$workdir/ubuntu-init"; then exit 1; fi
  grep -Fq "$(cut -d' ' -f1-2 "$workdir/ubuntu-key.pub")" "$workdir/ubuntu-init"
  node qm guest exec "$id" --timeout 0 -- cloud-init status --wait --long |
    jq -e 'if .exitcode == 0 then true else error(."out-data" // ."err-data" // "cloud-init failed") end'
  node qm guest exec "$id" -- cat /etc/ssh/ssh_host_ed25519_key.pub |
    jq -er 'select(.exitcode == 0) | "ubuntu " + ."out-data"' > "$workdir/ubuntu-known"
  ip=$(node homelab-ip ubuntu)
  ssh -F "$HOMELAB_SSH_CONFIG" -J "$HOMELAB_NODE" -i "$workdir/ubuntu-key" -o BatchMode=yes \
    -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o HostKeyAlias=ubuntu -o UserKnownHostsFile="$workdir/ubuntu-known" \
    "ubuntu@$ip" '. /etc/os-release && test "$ID $VERSION_ID" = "ubuntu 24.04" && test "$(id -un)" = ubuntu && sudo -n true && echo "$PRETTY_NAME"'
  destroy
)

destroy() {
(
  pve_token "$HOMELAB_NODE"
  export SSL_CERT_FILE=$workdir/ca-bundle.pem
  terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
  test -z "$(terraform -chdir="$TF_DIR" state list)"
)
tokens_gone
}

case "${1:-}" in
  platform) source "$fixture/platform.sh" ;;
  deploy|ubuntu|destroy) "$1" ;;
  *) echo "Usage: $0 deploy|ubuntu|platform|destroy" >&2; exit 2 ;;
esac
