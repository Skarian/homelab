#!/usr/bin/env bash
set -euo pipefail
repo=$PWD
fixture=$repo/tests/proxmox
source "$repo/proxmox/api-token.sh"
node() { ssh -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" "$@"; }
tokens_gone() { node pveum user token list terraform@pve --output-format json | jq -e 'length == 0'; }
check_app() { node python3 - '"$(homelab-ip probe)"' "$@" < "$repo/tests/check-probe.py"; }

connect() {
workdir=$RUNNER_TEMP/homelab-$1
export HOMELAB_WORKDIR=$workdir HOMELAB_NODE=$1-pve HOMELAB_SERVICES=$workdir/services
export HOMELAB_SSH_CONFIG=$workdir/ssh_config HOMELAB_INVENTORY=$workdir/inventory.ini
export PVE_CA_FILE=$workdir/pve-root-ca.pem TF_DIR=$workdir/terraform
export PVE_VM_STORAGE=local-lvm TF_VAR_vm_datastore_id=local-lvm
export TF_VAR_guests='{"probe":{"app":"probe","cores":1}}'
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
# Keep the root directory available for the separate qcow2 and data-disk tests.
node pvesm set local --content iso,vztmpl,backup,images,snippets
printf '[proxmox]\npve1 ansible_host=%s ansible_user=root\n' "$HOMELAB_NODE" > "$HOMELAB_INVENTORY"
mkdir "$TF_DIR" "$HOMELAB_SERVICES"
ln -s "$repo"/tests/services/{probe,web} "$repo/config/services/factory" "$HOMELAB_SERVICES/"
cp "$repo"/terraform/{main.tf,provider.tf,versions.tf,.terraform.lock.hcl} "$TF_DIR/"
# Nested runners expose a different extended CPU feature set from run to run.
# Use a fixed guest model for this fixture, including the native address move.
cp "$fixture/cpu_override.tf" "$TF_DIR/"
}

independent_vms() (
  echo 'Migrating the existing Delphi VM to native Terraform'
  TF_VAR_guests='{"delphi":{"cores":1,"memory_mb":1024}}' "$repo/deploy/node.sh"
  id=$(terraform -chdir="$TF_DIR" output -json guests | jq -er .delphi.id)
  node qm guest exec "$id" --timeout 0 -- cloud-init status --wait | jq -e '.exitcode == 0'
  ssh-keygen -q -t ed25519 -N '' -f "$workdir/owner"
  ssh -F "$workdir/guest-ssh-config" delphi 'cat >> .ssh/authorized_keys && echo owner-data > marker' < "$workdir/owner.pub"
  owner() {
    ssh -F "$HOMELAB_SSH_CONFIG" -J "$HOMELAB_NODE" -i "$workdir/owner" -o BatchMode=yes \
      -o HostKeyAlias="$1" -o UserKnownHostsFile="$workdir/guest_known_hosts" \
      "debian@$(node homelab-ip "$1")" "$2"
  }
  identity() {
    node qm config "$id"
    owner delphi 'cat /proc/sys/kernel/random/boot_id /etc/machine-id /etc/ssh/ssh_host_ed25519_key.pub .ssh/authorized_keys marker'
  }
  identity > "$workdir/before"
  grep -Fx owner-data "$workdir/before"
  export TF_VAR_guests='{}' TF_VAR_owner_key
  TF_VAR_owner_key=$(cat "$workdir/owner.pub")
  cp "$fixture/guests.tf" "$TF_DIR/host.tf"
  echo 'locals { workloads = toset(["delphi"]) }' > "$TF_DIR/names.tf"
  "$repo/deploy/node.sh"
  jq -e --arg id "$id" '[.resource_changes[] | select(.type == "proxmox_virtual_environment_vm")] |
    length == 1 and (.[0] | .previous_address == "proxmox_virtual_environment_vm.debian[\"delphi\"]" and
      .address == "proxmox_virtual_environment_vm.workload[\"delphi\"]" and .change.actions == ["no-op"] and
      (.change.after.vm_id | tostring) == $id)' "$workdir/plan.json"
  identity | cmp "$workdir/before" -
  test ! -s "$workdir/guests.tsv"
  echo 'Adding experiments with a second NIC and its own cloud-init login'
  echo 'locals { workloads = toset(["delphi", "experiments"]) }' > "$TF_DIR/names.tf"
  "$repo/deploy/node.sh"
  jq -e '[.resource_changes[] | select(.change.actions != ["no-op"]) |
    [.address,.change.actions]] == [["proxmox_virtual_environment_vm.workload[\"experiments\"]",["create"]]]' "$workdir/plan.json"
  second=$(terraform -chdir="$TF_DIR" output -json workload_ids | jq -er .experiments)
  node qm guest exec "$second" --timeout 0 -- cloud-init status --wait | jq -e '.exitcode == 0'
  node qm config "$second" | grep -E '^net1: .*link_down=1'
  node qm guest exec "$second" -- cat /etc/ssh/ssh_host_ed25519_key.pub |
    jq -er 'select(.exitcode == 0) | "experiments " + ."out-data"' >> "$workdir/guest_known_hosts"
  owner experiments 'test "$(id -un)" = debian && cat /etc/machine-id' > "$workdir/experiments-id"
  grep -Exq '[0-9a-f]{32}' "$workdir/experiments-id"
  if grep -Fxf "$workdir/experiments-id" "$workdir/before"; then exit 1; fi
  identity | cmp "$workdir/before" -
  test ! -s "$workdir/guests.tsv"
  echo 'Preserving a deliberate stop across a routine deployment'
  node qm shutdown "$second" --timeout 120
  "$repo/deploy/node.sh"
  jq -e 'all(.resource_changes[]; .change.actions == ["no-op"])' "$workdir/plan.json"
  node qm status "$second" | grep -Fx 'status: stopped'
  identity | cmp "$workdir/before" -
  destroy
  rm "$TF_DIR"/{names,host}.tf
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

TF_VAR_guests='{}' "$repo/deploy/node.sh"
terraform -chdir="$TF_DIR" output -json guests | jq -e '. == {}'

echo '::group::Refuse an oversized VM before apply'
if TF_VAR_guests='{"oversize":{"memory_mb":16384,"os_disk_gb":256}}' \
    "$repo/deploy/node.sh" > "$workdir/oversize.log" 2>&1; then exit 1; fi
grep 'Insufficient capacity.*bytes of RAM.*bytes on local-lvm' "$workdir/oversize.log" ||
  { tail -30 "$workdir/oversize.log"; exit 1; }
node pvesh get /cluster/resources --type vm --output-format json | jq -e 'all(.[]; .vmid != 9001)'
terraform -chdir="$TF_DIR" state list > "$workdir/still-empty"
test ! -s "$workdir/still-empty"
tokens_gone
echo '::endgroup::'

independent_vms
proxbase cp "$fixture/serial-console.py" trial:pve1:/tmp/serial-console.py
proxbase ssh trial pve1 -- python3 /tmp/serial-console.py > "$workdir/guest-console.log" 2>&1 &
console_pid=$!
"$repo/deploy/node.sh" -e app_version=v1
kill "$console_pid" 2>/dev/null || true
check_app v1 "persistent-record-$GITHUB_RUN_ID" write
guest 'systemctl is-enabled homelab-probe && ! command -v docker'
if guest 'sudo bash -se -- 0' < "$repo/guests/prepare.sh" 2>"$workdir/switch.log"; then exit 1; fi
grep 'Retire the native application' "$workdir/switch.log"
guest 'systemctl is-active homelab-probe'
tokens_gone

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

update() {
"$repo/deploy/node.sh" -e app_version=v2 | tee "$workdir/update.log"
grep -E '^pve1 +: .* changed=0 ' "$workdir/update.log"
grep 'No changes. Your infrastructure matches the configuration.' "$workdir/update.log"
check_app v2 "persistent-record-$GITHUB_RUN_ID" read
(
  source "$fixture/inspect-capacity.sh"
)
tokens_gone
}

backup_config() {
node_ip=$(node ip -4 -br addr show vmbr0 | awk '{print $3}' | cut -d/ -f1)
ssh-keygen -q -t ed25519 -N '' -f "$workdir/backup-key"
node 'mkdir -p /var/lib/homelab-backups && cat >> /root/.ssh/authorized_keys' < "$workdir/backup-key.pub"
jq -n --arg ip "$node_ip" --rawfile key "$workdir/backup-key" \
  --arg known "$(node 'cat /etc/ssh/ssh_host_*_key.pub' | awk -v ip="$node_ip" '{print ip, $1, $2}')" '{
    backup_repository: "rclone:node:/var/lib/homelab-backups/probe", backup_password: "test-only $HOME & space",
    rclone_known_hosts: $known,
    rclone_config: "[node]\ntype = sftp\nhost = \($ip)\nuser = root\nknown_hosts_file = /etc/homelab-rclone.known_hosts\nkey_pem = \($key | rtrimstr("\n") | gsub("\n"; "\\n"))\n"
  }' > "$workdir/backup-vars.json"
}

guest() { ssh -F "$workdir/guest-ssh-config" probe "$@"; }
reject_restore() {
  if "$repo/deploy/node.sh" -e "@$workdir/backup-vars.json" "$@" > "$workdir/rejected.log" 2>&1; then
    echo "Unexpected restore success"; exit 1
  fi
  tail -25 "$workdir/rejected.log"
  grep -Fq 'TASK [Restore the latest backup' "$workdir/rejected.log"
  guest 'test ! -e /var/lib/homelab-probe/data.sqlite3 && ! systemctl is-active --quiet homelab-probe'
}

stop_writer() {
  echo 'Stopping the writer and taking a final backup'
  TF_VAR_guests=$(jq -c '.probe.app="probe-stopped"' <<<"$TF_VAR_guests") "$repo/deploy/node.sh"
}
check_stopped() {
  guest 'for unit in homelab-probe.service homelab-backup.timer; do
    test "$(systemctl is-active "$unit")" = inactive && test "$(systemctl is-enabled "$unit")" = disabled || exit 1
  done'
}

restore() {
backup_config
"$repo/deploy/node.sh" -e app_version=v2 -e "@$workdir/backup-vars.json" -e initialize_backup=true
node 'cp -a /var/lib/homelab-backups/probe /var/lib/homelab-backups/empty'
guest "echo $GITHUB_RUN_ID > /var/lib/homelab-probe/files/marker"
stop_writer
check_stopped
guest 'test ! -e /var/lib/homelab-probe && test -s /var/lib/homelab-probe.retired-*/data.sqlite3'
(
  pve_token "$HOMELAB_NODE"
  SSL_CERT_FILE=$workdir/ca-bundle.pem terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
)
for invalid in backup_password=wrong backup_repository=rclone:node:/var/lib/homelab-backups/{missing,empty}; do
  reject_restore -e "$invalid"
done
node 'test ! -e /var/lib/homelab-backups/missing/config'
guest 'sudo bash -se' <<'PARTIAL'
set -a; . /etc/homelab-backup.env
RESTIC_REPOSITORY=/tmp/files-only
restic init
touch /var/lib/homelab-probe/files/partial
restic backup --host probe /var/lib/homelab-probe/files
rm /var/lib/homelab-probe/files/partial
python3 -c "import sqlite3; sqlite3.connect('/var/backups/probe.sqlite3').execute('CREATE TABLE records (id INTEGER PRIMARY KEY, value TEXT)')"
PARTIAL
reject_restore -e backup_repository=/tmp/files-only
guest 'test ! -e /var/lib/homelab-probe/files/partial && echo local > /var/lib/homelab-probe/files/marker'
"$repo/deploy/node.sh" -e app_version=v2 -e "@$workdir/backup-vars.json"
guest "sudo sh -c 'grep -Fx local /var/lib/probe-recovery.*/files/marker'"
guest "grep -Fx $GITHUB_RUN_ID /var/lib/homelab-probe/files/marker"
check_app v2 "persistent-record-$GITHUB_RUN_ID" read
tokens_gone
}

isolation() {
  local guest=$1 id host peer boot_id restarted name vm ip
  local -a run=(sudo)
  if [[ $guest == factory ]]; then run+=(-Hu factory); fi
  read -r id peer < <(terraform -chdir="$TF_DIR" output -json guests | jq -r --arg vm "$guest" '[.[$vm].id,.probe.ip] | @tsv')
  host=$(node ip -4 -br addr show vmbr0 | awk '{print $3}' | cut -d/ -f1)
  connections() {
    ssh -F "$workdir/guest-ssh-config" "$guest" "${run[@]}" python3 - "$host" "$peer" "$1" "$guest" <<'PY'
import errno, socket, sys
from urllib.request import urlopen
host, peer, mode, guest = sys.argv[1:]
expected = (0,) if mode == 'open' else (errno.EAGAIN, errno.ETIMEDOUT)
blocked = [(host, 22), (host, 8006), (peer, 22)]
if guest == 'factory':
    blocked.append((peer, 8080))
for addr in blocked:
    with socket.socket() as s:
        s.settimeout(3)
        result = s.connect_ex(addr)
        print(mode, addr, result)
        assert result in expected, (addr, result)
if guest == 'web':
    assert urlopen(f'http://{peer}:8080/', timeout=5).status == 200
PY
  }
  connections open
  node bash -se -- "$id" "$host" "$peer" "$guest" <<'NODE'
id=$1
pvesh set /cluster/firewall/options --enable 1 --policy_in ACCEPT
qm shutdown "$id" --timeout 120
net=$(qm config "$id" | sed -n 's/^net0: //p')
qm set "$id" --net0 "${net/,firewall=0/},firewall=1"
allow=
if [[ $4 == web ]]; then allow="OUT ACCEPT -dest $3 -p tcp -dport 8080"; fi
cat > "/etc/pve/firewall/$id.fw" <<EOF
[OPTIONS]
enable: 1
dhcp: 1
macfilter: 1
policy_in: DROP
policy_out: DROP

[RULES]
IN ACCEPT -source $2 -p tcp -dport 22
$allow
EOF
if [[ $4 == factory ]]; then qm start "$id"; fi
NODE
  if [[ $guest == factory ]]; then
    local deadline=$((SECONDS+180))
    until ip=$(node homelab-ip factory); do (( SECONDS < deadline )) || return 1; sleep 2; done
    sed -i "/^Host factory$/,+1 s/HostName .*/HostName $ip/" "$workdir/guest-ssh-config"
    until ssh -o ConnectTimeout=5 -F "$workdir/guest-ssh-config" factory true; do
      (( SECONDS < deadline )) || return 1
      sleep 2
    done
    connections filtered || { node pve-firewall status; return 1; }
    return
  fi
  echo 'Restarting the disposable Proxmox host with the web VM powered off'
  boot_id=$(node cat /proc/sys/kernel/random/boot_id)
  proxbase stop trial
  proxbase start trial
  until restarted=$(node cat /proc/sys/kernel/random/boot_id); do sleep 2; done
  test "$restarted" != "$boot_id"
  node 'systemctl is-system-running --wait; systemctl is-active pve-guests.service'
  local ready_by=$((SECONDS+300))
  while read -r name vm _ <&3; do
    echo "Waiting for SSH and port 8080 on $name (VM $vm)"
    node qm status "$vm" | grep -Fx 'status: running'
    until node qm guest exec "$vm" -- bash -c "'systemctl is-active --quiet ssh && : </dev/tcp/127.0.0.1/8080'" |
      jq -e '.exitcode == 0' >/dev/null; do
      (( SECONDS < ready_by )) || { echo "$name did not become ready after host restart" >&2; return 1; }
      sleep 2
    done
    ip=$(node homelab-ip "$name")
    echo "$name now reaches the host from $ip"
    sed -i "/^Host $name$/,+1 s/HostName .*/HostName $ip/" "$workdir/guest-ssh-config"
    if [[ $name == probe && $peer != "$ip" ]]; then
      peer=$ip
      node pvesh set "/nodes/pve1/qemu/$id/firewall/rules/1" --dest "$peer"
    fi
  done 3< "$workdir/guests.tsv"
  on_web 'sudo cloud-init status --wait && hostname && mountpoint /srv'
  check_disk_sizes
  test "$(web_key)" = "$replacement_key"
  check_files
  connections filtered || { node pve-firewall status; return 1; }
  echo 'PASS: host restart preserved guest data, SSH in and probe HTTP out, management and peer SSH timed out'
}

native() {
  if [[ ${GITHUB_EVENT_NAME:-} != workflow_dispatch ]] && git diff --quiet HEAD^ HEAD -- config/services/factory/{app.yml,native} tests/proxmox/connected.sh; then return; fi
  local guests
  guests=$(jq -c '.factory={app:"factory",cores:1,data_disk:{datastore:"local",size_gb:1}}' <<<"$TF_VAR_guests")
  workspace() { ssh -F "$workdir/guest-ssh-config" factory "sudo -Hu factory sh -ec 'cd /srv/factory && $1'"; }
  TF_VAR_guests="$guests" "$repo/deploy/node.sh"
  isolation factory
  ssh -F "$workdir/guest-ssh-config" factory 'test -s ~/.ssh/authorized_keys && sudo -Hu factory bash -se' <<'NATIVE'
mountpoint /srv
if command -v docker; then exit 1; fi
if sudo -n true; then exit 1; fi
test ! -r /home/debian/.ssh/authorized_keys
cd ~
test "$PWD" = /srv/factory
test -w .
for file in /usr/local/bin/pi /opt/pi-*/bin/{node,pi}; do
  test -x "$file"
  test ! -w "$file"
done
pi --version
NATIVE
  workspace 'mkdir work && head -c 4096 /dev/urandom > work/.marker && sha256sum work/.marker' > "$workdir/expected"
  export RESTIC_REPOSITORY=$workdir/native-backup RESTIC_PASSWORD=test-only
  restic init
  workspace 'tar -cf - work' | restic backup --stdin --stdin-filename work.tar
  ALLOW_DELETE='proxmox_virtual_environment_vm.debian["factory"]' "$repo/deploy/node.sh"
  TF_VAR_guests="$guests" "$repo/deploy/node.sh"
  isolation factory
  restic dump latest /work.tar | workspace 'test ! -e work && tar -xf -'
  workspace 'test -w work/.marker && sha256sum work/.marker' | cmp "$workdir/expected" -
  echo "PASS: Factory recovered a writable workspace from runner-held Restic after VM replacement"
  ALLOW_DELETE='proxmox_virtual_environment_vm.debian["factory"]' "$repo/deploy/node.sh"
  tokens_gone
}

workloads() {
on_web() { ssh -F "$workdir/guest-ssh-config" web "$@"; }
web_key() { on_web cat /etc/ssh/ssh_host_ed25519_key.pub | awk '/^ssh-ed25519 / {print $2}'; }
check_disk_sizes() {
  on_web 'df -B1 --output=size / /srv' | awk 'NR==2 {root=$1} NR==3 {data=$1} END {exit !(root>20*1024^3 && data>1024^3)}'
}
check_files() {
  on_web "python3 -c 'import urllib.request; print(urllib.request.urlopen(\"http://localhost:8080\").read().decode())'" | grep -Fx "$GITHUB_RUN_ID"
  check_app v2 "persistent-record-$GITHUB_RUN_ID" read
}
storage=$(node pvesh get /nodes/pve1/storage --output-format json |
  jq -er '.[] | select(.storage == "homelab" and .type == "lvmthin" and .active == 1) | .storage')
node pvs --reportformat json --units b --nosuffix -o pv_size --select vg_name=homelab |
  jq -e '.report[0].pv | length == 3 and all(.[]; (.pv_size | tonumber) < 20*1024*1024*1024)'
plain=$(jq -c --arg storage "$storage" '.web={cores:1,datastore:$storage,data_disk:{datastore:"local",size_gb:1}}' <<<"$TF_VAR_guests")
TF_VAR_guests="$plain" "$repo/deploy/node.sh"
web_id=$(terraform -chdir="$TF_DIR" output -json guests | jq -r .web.id)
node homelab-ip web --with-id | grep "^web $web_id "
node qm config "$web_id" | grep "^scsi0: $storage:"
node qm config "$web_id" | grep '^virtio1: local:'
on_web 'mountpoint /srv'
boot=$(on_web cat /proc/sys/kernel/random/boot_id)
original_key=$(web_key)
on_web 'test "$(nproc)" = 1 && ! command -v docker'
stack=$(jq -c '.web.app="web"' <<<"$plain")
TF_VAR_guests="$stack" TRIAL_PASS=resume "$repo/deploy/node.sh"
if on_web 'sudo bash -se -- 1 native' < "$repo/guests/prepare.sh" 2>"$workdir/switch.log"; then exit 1; fi
grep 'Use a fresh VM' "$workdir/switch.log"
on_web 'test ! -e /etc/homelab-native'
test "$(on_web cat /proc/sys/kernel/random/boot_id)" = "$boot"
on_web "sudo docker-compose -f /opt/homelab/compose.yml exec -T web sh -c 'echo $GITHUB_RUN_ID > /www/index.html'"
plain=$(jq -c '.web.alias="athens" | .web.os_disk_gb=22 | .web.data_disk.size_gb=2' <<<"$plain")
stack=$(jq -c '.web.app="web"' <<<"$plain")
TF_VAR_guests="$stack" "$repo/deploy/node.sh"
node qm config "$web_id" | grep -Fx 'name: athens'
check_disk_sizes
check_files
for change in 'del(.web.data_disk)' '.web.data_disk.size_gb=1' '.web.os_disk_gb=20'; do
  if TF_VAR_guests=$(jq -c "$change" <<<"$stack") "$repo/deploy/node.sh" > "$workdir/disk.log" 2>&1; then exit 1; fi
  grep 'Only disk growth' "$workdir/disk.log" || { tail -30 "$workdir/disk.log"; exit 1; }
done
echo 'PASS: rename and growth preserved data, shrink and detach were refused'
TF_VAR_guests="$plain" TRIAL_PASS=resume "$repo/deploy/node.sh"
on_web 'test ! -e /opt/homelab/compose.yml && test -z "$(sudo docker ps -q)"'
TF_VAR_guests="$stack" "$repo/deploy/node.sh"
check_files
echo 'PASS: web files survived stack removal and recreation'

export RESTIC_REPOSITORY=$workdir/web-backup RESTIC_PASSWORD=test-only
restic init
bash "$repo/backups/compose-data.sh" backup web
on_web 'timeout 60 bash -c "until : </dev/tcp/127.0.0.1/8080; do sleep 1; done"'
check_files
TF_VAR_guests="$plain" "$repo/deploy/node.sh"
ALLOW_DELETE='proxmox_virtual_environment_vm.debian["web"]' "$repo/deploy/node.sh"
TF_VAR_guests="$plain" "$repo/deploy/node.sh"
test "$(on_web cat /proc/sys/kernel/random/boot_id)" != "$boot"
replacement_key=$(web_key)
[[ -n $original_key && -n $replacement_key && $replacement_key != "$original_key" ]]
on_web hostname
tar -cf - --files-from /dev/null | restic backup --host other.web --stdin --stdin-filename web.tar
if HOMELAB_NODE= bash "$repo/backups/compose-data.sh" restore web 2> "$workdir/source.log"; then exit 1; fi
grep -F 'source node ID' "$workdir/source.log"
bash "$repo/backups/compose-data.sh" restore web
stack=$(jq -c 'del(.web.alias)' <<<"$stack")
TF_VAR_guests="$stack" "$repo/deploy/node.sh"
node qm config "$(terraform -chdir="$TF_DIR" output -json guests | jq -r .web.id)" | grep -Fx 'name: web'
check_files
echo 'PASS: replacement web VM served the restored file and probe retained its record'
if [[ ${GITHUB_EVENT_NAME:-} != workflow_dispatch ]] && git diff --quiet HEAD^ HEAD -- config/services/factory/release; then
  isolation web
  return
fi
local revision digest
load_factory() {
  local archive=$workdir/factory.tar.gz image
  read -r revision digest
  echo "Loading Factory $revision on the disposable web VM"
  curl -fsSL "https://github.com/Skarian/factory/releases/download/pi-$revision/factory.tar.gz" -o "$archive"
  echo "$digest  $archive" | sha256sum -c -
  image=$(tar -xOzf "$archive" manifest.json | jq -er '.[0].Config | split("/")[-1]')
  on_web 'sudo docker load' < "$archive"
  on_web 'sudo docker image inspect factory --format "{{.Id}}"' | grep -Fx "sha256:$image"
}
load_factory < config/services/factory/release
curl -fsSL "https://raw.githubusercontent.com/Skarian/factory/$revision/smoke.sh" -o "$workdir/smoke.sh"
on_web 'sudo bash -s -- --prepare factory-model' < "$workdir/smoke.sh"
isolation web
on_web 'sudo bash -s -- factory factory-model' < "$workdir/smoke.sh"
if ! git diff --quiet --diff-filter=M HEAD^ HEAD -- config/services/factory/release; then
  echo "Rolling back to the previous Factory image with the same offline test"
  git show HEAD^:config/services/factory/release | load_factory
  on_web 'sudo bash -s -- factory factory-model' < "$workdir/smoke.sh"
fi
on_web 'sudo docker volume rm factory-model'
}

move() {
echo 'Preparing independent destination'
sed 's/name: trial/name: target/; s/memory: 7G/memory: 5G/; s/dataDisks:.*/dataDisks: []/' "$fixture/cluster.yml" > "$workdir/target.yml"
proxbase create target -f "$workdir/target.yml" --pve-version 9.2-1
local source=$workdir/guest-ssh-config
guest 'cd /etc && sudo mv homelab-restic-password homelab-restic-password.held'
if stop_writer; then echo 'Move continued despite missing backup password'; exit 1; fi
check_stopped
guest 'systemctl is-failed --quiet homelab-backup.service && test -s /var/lib/homelab-probe/data.sqlite3 &&
  cd /etc && sudo mv homelab-restic-password.held homelab-restic-password'
stop_writer
check_stopped
echo 'PASS: failed final backup kept source data for retry with writer and timer disabled'
(
  connect target
  setup_node target
  backup_config
  transfer() {
    (connect trial; node tar -C /var/lib/homelab-backups -cf - "$@" probe) |
      node tar -C /var/lib/homelab-backups -xf -
  }
  echo 'Simulating an incomplete transfer with snapshots but no data packs'
  transfer --exclude=probe/data
  reject_restore
  stop_writer
  (
    connect trial
    "$repo/deploy/node.sh" -e "@$workdir/backup-vars.json"
    check_app v2 "persistent-record-$GITHUB_RUN_ID" read
    echo 'PASS: source resumed after incomplete transfer'
    check_app v2 "after-rollback-$GITHUB_RUN_ID" write
    stop_writer
  )
  echo 'Transferring the complete repository and restoring on the destination'
  transfer
  "$repo/deploy/node.sh" -e "@$workdir/backup-vars.json"
  check_app v2 "after-rollback-$GITHUB_RUN_ID" read
  guest "grep -Fx $GITHUB_RUN_ID /var/lib/homelab-probe/files/marker"
  ssh -F "$source" probe 'test "$(systemctl is-active homelab-probe)" = inactive'
  echo 'PASS: destination restored the final record and file with the source stopped'
  check_app v2 "return-$GITHUB_RUN_ID" write
  guest "echo return-$GITHUB_RUN_ID > /var/lib/homelab-probe/files/marker"
  stop_writer
  stop_writer
  check_stopped
  node tar -C /var/lib/homelab-backups -cf - probe | (connect trial; node tar -C /var/lib/homelab-backups -xf -)
  (
    connect trial
    "$repo/deploy/node.sh" -e "@$workdir/backup-vars.json"
    check_app v2 "return-$GITHUB_RUN_ID" read
    guest "grep -Fx return-$GITHUB_RUN_ID /var/lib/homelab-probe/files/marker"
    echo 'PASS: original host restored the later destination writes'
  )
  destroy
)
}

ubuntu() (
  export TF_VAR_guests='{}' TF_VAR_template_vm_id=9002 TF_VAR_owner_key
  ssh-keygen -q -t ed25519 -N '' -f "$workdir/ubuntu-key"
  TF_VAR_owner_key=$(cat "$workdir/ubuntu-key.pub")
  # Proxmox 9.2 generates the deprecated scalar user field for ciuser.
  # Exercise native cloud-init user data and require a clean first boot.
  {
    echo '#cloud-config'
    jq -n --arg key "$TF_VAR_owner_key" '{ssh_pwauth:false,users:[{
      name:"owner",shell:"/bin/bash",lock_passwd:true,
      sudo:"ALL=(ALL) NOPASSWD:ALL",ssh_authorized_keys:[$key]}]}'
  } | node 'mkdir -p /var/lib/vz/snippets && cat > /var/lib/vz/snippets/ubuntu-owner.yaml'
  cp "$fixture/guests.tf" "$TF_DIR/host.tf"
  echo 'locals { workloads = toset(["ubuntu"]) }' > "$TF_DIR/names.tf"
  "$repo/deploy/node.sh"
  id=$(terraform -chdir="$TF_DIR" output -json workload_ids | jq -er .ubuntu)
  node qm guest exec "$id" --timeout 0 -- cloud-init status --wait --long |
    jq -e 'if .exitcode == 0 then true else error(."out-data" // ."err-data" // "cloud-init failed") end'
  node qm guest exec "$id" -- cat /etc/ssh/ssh_host_ed25519_key.pub |
    jq -er 'select(.exitcode == 0) | "ubuntu " + ."out-data"' > "$workdir/ubuntu-known"
  ip=$(node qm guest exec "$id" -- hostname -I | jq -er 'select(.exitcode == 0)."out-data" | split(" ")[0]')
  ssh -F "$HOMELAB_SSH_CONFIG" -J "$HOMELAB_NODE" -i "$workdir/ubuntu-key" -o BatchMode=yes \
    -o HostKeyAlias=ubuntu -o UserKnownHostsFile="$workdir/ubuntu-known" \
    "owner@$ip" '. /etc/os-release && test "$ID $VERSION_ID" = "ubuntu 24.04" && test "$(id -un)" = owner && echo "$PRETTY_NAME"'
  test ! -s "$workdir/guests.tsv"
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
  deploy|update|restore|native|workloads|move|ubuntu|destroy) "$1" ;;
  *) echo "Usage: $0 deploy|update|restore|native|workloads|move|ubuntu|platform|destroy" >&2; exit 2 ;;
esac
