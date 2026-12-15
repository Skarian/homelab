#!/usr/bin/env bash
# One phase of the connected Proxbase test per workflow step; phases share $workdir.
set -euo pipefail
repo=$PWD
fixture=$repo/proxmox/tests/proxbase
workdir=$RUNNER_TEMP/homelab-connected
export HOMELAB_WORKDIR=$workdir HOMELAB_NODE=trial-pve
export HOMELAB_SSH_CONFIG=$workdir/ssh_config HOMELAB_INVENTORY=$workdir/inventory.ini
export PVE_CA_FILE=$workdir/pve-root-ca.pem TF_DIR=$workdir/terraform
export PVE_VM_STORAGE=local TF_VAR_vm_datastore_id=local
mkdir -p "$workdir"
source "$repo/scripts/pve-token.sh"
node() { ssh -F "$HOMELAB_SSH_CONFIG" trial-pve "$@"; }
tokens_gone() { node pveum user token list terraform@pve --output-format json | jq -e 'length == 0'; }
check_app() { node python3 - "$(terraform -chdir="$TF_DIR" output -json guests | jq -r .probe.ip)" "$@" < "$fixture/check-app.py"; }

# Trust comes from the fixture: Proxbase pins each node's host key when it installs it
# and exports the cluster CA over that verified connection.
proxbase env trial --format json > "$workdir/proxbase.json"
export TF_VAR_pve_endpoint
TF_VAR_pve_endpoint=$(jq -r .endpoint "$workdir/proxbase.json")

deploy() {
proxbase ssh trial pve1 -- true # writes Proxbase's pinned known_hosts
jq -r '"Host trial-pve\n  HostName 127.0.0.1\n  Port \(.nodes[0].sshPort)\n  User root\n  IdentityFile \(.sshKey)"' \
  "$workdir/proxbase.json" > "$HOMELAB_SSH_CONFIG"
cat >> "$HOMELAB_SSH_CONFIG" <<EOF
Host *
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ${XDG_DATA_HOME:-$HOME/.local/share}/proxbase/clusters/trial/run/known_hosts
EOF
cp "$(jq -r .caCert "$workdir/proxbase.json")" "$PVE_CA_FILE"
printf '[proxmox]\npve1 ansible_host=trial-pve ansible_user=root\n' > "$HOMELAB_INVENTORY"
mkdir "$TF_DIR"
cp "$repo"/terraform/{main,provider,versions}.tf "$TF_DIR/" # disposable local state

echo '::group::Reject a node presenting a different SSH host key'
ssh-keygen -q -t ed25519 -N '' -f "$workdir/impostor"
port=$(jq -r '.nodes[0].sshPort' "$workdir/proxbase.json")
echo "[127.0.0.1]:$port $(cut -d' ' -f1,2 "$workdir/impostor.pub")" > "$workdir/impostor_known_hosts"
! node -o UserKnownHostsFile="$workdir/impostor_known_hosts" true 2> "$workdir/ssh.err"
grep 'Host key verification failed' "$workdir/ssh.err"
echo '::endgroup::'

# Record the guest's serial console; the workflow prints it only if a step fails.
proxbase cp "$fixture/serial-console.py" trial:pve1:/tmp/serial-console.py
proxbase ssh trial pve1 -- python3 /tmp/serial-console.py > "$workdir/guest-console.log" 2>&1 &
console_pid=$!
"$repo/scripts/deploy.sh" -e app_version=v1
kill "$console_pid" 2>/dev/null || true
check_app v1 "persistent-record-$GITHUB_RUN_ID" write
tokens_gone

echo '::group::Reject an API certificate from an untrusted CA or for another name'
(
  pve_token trial-pve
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
# A second deployment must leave host configuration and infrastructure unchanged.
"$repo/scripts/deploy.sh" -e app_version=v2 | tee "$workdir/update.log"
grep -E '^pve1 +: .* changed=0 ' "$workdir/update.log"
grep 'No changes. Your infrastructure matches the configuration.' "$workdir/update.log"
check_app v2 "persistent-record-$GITHUB_RUN_ID" read
tokens_gone
}

restore() {
# Back up through an SFTP remote on the node (Google Drive in the lab), replace the
# guest, and let the next deployment restore its data into the fresh guest.
node_ip=$(node ip -4 -br addr show vmbr0 | awk '{print $3}' | cut -d/ -f1)
ssh-keygen -q -t ed25519 -N '' -f "$workdir/backup-key"
node 'mkdir -p /var/lib/homelab-backups && cat >> /root/.ssh/authorized_keys' < "$workdir/backup-key.pub"
jq -n --arg ip "$node_ip" --rawfile key "$workdir/backup-key" \
  --arg known "$(node 'cat /etc/ssh/ssh_host_*_key.pub' | awk -v ip="$node_ip" '{print ip, $1, $2}')" '{
    backup_repository: "rclone:node:/var/lib/homelab-backups/probe", backup_password: "test-only $HOME & space",
    rclone_known_hosts: $known,
    rclone_config: "[node]\ntype = sftp\nhost = \($ip)\nuser = root\nknown_hosts_file = /etc/homelab-rclone.known_hosts\nkey_pem = \($key | rtrimstr("\n") | gsub("\n"; "\\n"))\n"
  }' > "$workdir/backup-vars.json"
"$repo/scripts/deploy.sh" -e app_version=v2 -e "@$workdir/backup-vars.json" -e initialize_backup=true
node 'cp -a /var/lib/homelab-backups/probe /var/lib/homelab-backups/empty'
guest() { ssh -F "$workdir/guest-ssh-config" probe "$@"; }
guest "echo $GITHUB_RUN_ID > /var/lib/homelab-probe/files/marker"
guest "sudo systemctl start homelab-backup.service || { sudo journalctl -u homelab-backup --no-pager; exit 1; }"
(
  pve_token trial-pve
  SSL_CERT_FILE=$workdir/ca-bundle.pem terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
)
# A failed restore must stop deployment before an empty application can start.
for invalid in backup_password=wrong backup_repository=rclone:node:/var/lib/homelab-backups/{missing,empty}; do
  if "$repo/scripts/deploy.sh" -e "@$workdir/backup-vars.json" -e "$invalid" > "$workdir/rejected.log" 2>&1; then
    echo "Accepted $invalid"; exit 1
  fi
  tail -25 "$workdir/rejected.log"
  grep -Fq 'TASK [Restore the latest backup' "$workdir/rejected.log"
  guest 'test ! -e /var/lib/homelab-probe/data.sqlite3 && ! systemctl is-active --quiet homelab-probe'
done
node 'test ! -e /var/lib/homelab-backups/missing/config'
"$repo/scripts/deploy.sh" -e app_version=v2 -e "@$workdir/backup-vars.json"
guest "grep -Fx $GITHUB_RUN_ID /var/lib/homelab-probe/files/marker"
check_app v2 "persistent-record-$GITHUB_RUN_ID" read
tokens_gone
}

workloads() {
on_web() { ssh -F "$workdir/guest-ssh-config" web "$@"; }
check_files() {
  on_web "python3 -c 'import urllib.request; print(urllib.request.urlopen(\"http://localhost:8080\").read().decode())'" | grep -Fx "$GITHUB_RUN_ID"
  check_app v2 "persistent-record-$GITHUB_RUN_ID" read
}
storage=$(node pvesh get /nodes/pve1/storage --output-format json | jq -er '.[] | .storage | select(startswith("data-"))')
plain=$(jq -nc --arg storage "$storage" '{probe:{app:"probe"},web:{cores:1,datastore:$storage}}')
TF_VAR_guests="$plain" "$repo/scripts/deploy.sh"
node qm config "$(terraform -chdir="$TF_DIR" output -json guests | jq -r .web.id)" | grep "^scsi0: $storage:"
boot=$(on_web cat /proc/sys/kernel/random/boot_id)
on_web 'test "$(nproc)" = 1 && ! command -v docker'
stack=$(jq -c '.web.app="web"' <<<"$plain")
TF_VAR_guests="$stack" TRIAL_PASS=resume "$repo/scripts/deploy.sh"
test "$(on_web cat /proc/sys/kernel/random/boot_id)" = "$boot"
on_web "sudo docker-compose -f /opt/homelab/compose.yml exec -T web sh -c 'echo $GITHUB_RUN_ID > /www/index.html'"
TF_VAR_guests="$plain" "$repo/scripts/deploy.sh"
on_web 'test ! -e /opt/homelab/compose.yml && test -z "$(sudo docker ps -q)"'
TF_VAR_guests="$stack" "$repo/scripts/deploy.sh"
check_files
echo 'PASS: web files survived stack removal and recreation'

TF_VAR_guests="$plain" "$repo/scripts/deploy.sh"
export RESTIC_REPOSITORY=$workdir/web-backup RESTIC_PASSWORD=test-only
restic init
bash "$repo/scripts/compose-data.sh" backup web
ALLOW_DELETE='proxmox_virtual_environment_vm.debian["web"]' "$repo/scripts/deploy.sh"
TF_VAR_guests="$plain" "$repo/scripts/deploy.sh"
test "$(on_web cat /proc/sys/kernel/random/boot_id)" != "$boot"
bash "$repo/scripts/compose-data.sh" restore web
TF_VAR_guests="$stack" "$repo/scripts/deploy.sh"
check_files
echo 'PASS: replacement web VM served the restored file and probe retained its record'
}

destroy() {
(
  pve_token trial-pve
  export SSL_CERT_FILE=$workdir/ca-bundle.pem
  terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
  test -z "$(terraform -chdir="$TF_DIR" state list)"
)
tokens_gone
}

case "${1:-}" in
  deploy|update|restore|workloads|destroy) "$1" ;;
  *) echo "Usage: $0 deploy|update|restore|workloads|destroy" >&2; exit 2 ;;
esac
