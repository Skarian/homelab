#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$HOMELAB_WORKDIR
cd "${TF_DIR:-$repo/terraform}"
source "$repo/scripts/progress.sh"
source "$repo/scripts/pve-token.sh"
export ANSIBLE_CONFIG=$repo/proxmox/ansible.cfg
cat "${CA_BUNDLE:-/etc/ssl/certs/ca-certificates.crt}" "$PVE_CA_FILE" > "$work/ca-bundle.pem"
export SSL_CERT_FILE=$work/ca-bundle.pem
node() { ssh -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" "$@"; }

progress "Bootstrapping Proxmox on $HOMELAB_NODE"
ANSIBLE_SSH_ARGS="-F $HOMELAB_SSH_CONFIG" ansible-playbook -i "$HOMELAB_INVENTORY" \
  "$repo/proxmox/playbooks/bootstrap-proxmox.yml"

progress "Issuing a temporary API token on $HOMELAB_NODE"
pve_token "$HOMELAB_NODE"
progress "Initializing Terraform state for $HOMELAB_NODE"
terraform init -input=false -no-color -lockfile=readonly
progress "Planning guest changes on $HOMELAB_NODE"
terraform plan -input=false -no-color -out="$work/plan"
terraform show -json "$work/plan" > "$work/plan.json"
jq -r '.variables.guests.value[].app | select(. and . != "probe" and . != "probe-stopped")' "$work/plan.json" |
  while read -r stack; do
    [[ -f $repo/apps/$stack/compose.yml ]] || { echo "Missing apps/$stack/compose.yml"; exit 1; }
  done
if [[ ${TRIAL_PASS:-} == resume ]]; then
  progress "Checking that Terraform state and Proxmox agree before resuming"
  node pvesh get /cluster/resources --type vm --output-format json |
    jq -e --argjson guests "$(terraform output -json guests)" '
      . as $vms | all($guests | to_entries[]; . as $g |
        [$vms[] | select(.name == ($g.value.name // $g.key)) | .vmid] == [($g.value.id | tonumber)])'
  jq -e 'all((.resource_changes // [])[] | select(.type == "proxmox_virtual_environment_vm");
    .change.actions == ["no-op"])' "$work/plan.json"
fi
jq -e '
  def disks: [.disk[] | {interface,datastore_id,serial}] | sort_by(.interface);
  all((.resource_changes // [])[] | select(.type == "proxmox_virtual_environment_vm")
    | .change | select(.actions == ["update"]); .after as $new |
      (.before | disks) == ($new | disks) and
      all(.before.disk[]; . as $old | any($new.disk[];
        .interface == $old.interface and .size >= $old.size)))
  or error("Only disk growth is supported in place")' "$work/plan.json"
jq -e --arg allowed "${ALLOW_DELETE:-}" '
  [(.resource_changes // [])[] | select(.change.actions | index("delete")) | .address]
  - ($allowed | split(" ")) | if length > 0 then error("plan deletes \(.)") else true end' "$work/plan.json"
progress "Applying guest changes on $HOMELAB_NODE"
terraform apply -input=false -no-color "$work/plan"
if [[ ${TRIAL_PASS:-} == interrupt ]]; then
  progress "Simulating interruption after Terraform apply"
  exit 75
fi

: > "$work/guest_known_hosts"
: > "$work/guest-ssh-config"
terraform output -json guests | jq -r 'to_entries[] | [.key,.value.id,.value.ip,.value.data_disk_gb,.value.app] | @tsv' > "$work/guests.tsv"
while read -r name id ip _ <&3; do
  progress "Waiting for guest $name (VM $id) to report its SSH host key"
  until key=$(node qm guest exec "$id" -- cat /etc/ssh/ssh_host_ed25519_key.pub |
    jq -er 'select(.exitcode == 0)."out-data"'); do sleep 2; done
  progress "Installing temporary access for $name on $HOMELAB_NODE"
  echo "$name $key" >> "$work/guest_known_hosts"
  [[ -f $work/run-key ]] || ssh-keygen -q -t ed25519 -N '' -C homelab-run -f "$work/run-key"
  echo "expiry-time=\"$(date -u -d '+6 hours' +%Y%m%d%H%M)\" $(cat "$work/run-key.pub")" |
    node qm guest exec "$id" --pass-stdin 1 -- sh -ec "'echo ssh_deletekeys: false > /etc/cloud/cloud.cfg.d/99-homelab-ssh.cfg
      install -d -o debian -g debian -m 700 /home/debian/.ssh
      cat > /home/debian/.ssh/authorized_keys
      chown debian: /home/debian/.ssh/authorized_keys'" |
    jq -e '.exitcode == 0'
  cat >> "$work/guest-ssh-config" <<EOF
Host $name
  HostName $ip
  HostKeyAlias $name
  User debian
  ProxyJump $HOMELAB_NODE
  IdentityFile $work/run-key
  UserKnownHostsFile $work/guest_known_hosts
EOF
done 3< "$work/guests.tsv"
cat "$HOMELAB_SSH_CONFIG" >> "$work/guest-ssh-config"
export ANSIBLE_SSH_ARGS="-F $work/guest-ssh-config"
failed=()
while read -r name _ _ data_disk_gb app <&3; do
  printf '[app]\n%s\n' "$name" > "$work/apps.ini"
  progress "Checking guest storage on $name"
  ssh -F "$work/guest-ssh-config" "$name" "sudo bash -se -- $data_disk_gb" < "$repo/scripts/guest-storage.sh" ||
    { failed+=("$name"); continue; }
  progress "Configuring ${app:-standalone VM} on $name"
  if [[ $app == probe-stopped ]]; then
    progress "Stopping the probe and taking its final backup on $HOMELAB_NODE"
    ssh -F "$work/guest-ssh-config" probe 'sudo bash -se' <<'STOP'
for unit in homelab-probe.service homelab-backup.timer; do
  if [[ -f /etc/systemd/system/$unit ]]; then systemctl disable --now "$unit"; fi
done
cd /var/lib
[[ -d homelab-probe ]] || exit 0
while [[ $(systemctl show -p ActiveState --value homelab-backup.service) == activating ]]; do sleep 1; done
if [[ -f homelab-probe/data.sqlite3 ]]; then
  systemctl start homelab-backup.service
fi
mv -T homelab-probe "homelab-probe.retired-$(date +%s)"
STOP
  elif [[ $app == probe ]]; then
    ansible-playbook -i "$work/apps.ini" "$repo/apps/probe/app.yml" "$@" &&
      node 'curl -fsS "http://$(homelab-ip probe):8080/" >/dev/null'
  else
    ansible-playbook -i "$work/apps.ini" "$repo/apps/compose.yml" -e "stack=$app"
  fi || failed+=("$name")
done 3< "$work/guests.tsv"
if (( ${#failed[@]} )); then progress "Configuring guests ${failed[*]}"; exit 1; fi
