#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$HOMELAB_WORKDIR
export HOMELAB_SERVICES=${HOMELAB_SERVICES:-$repo/config/services}
cd "${TF_DIR:-$repo/terraform}"
source "$repo/deploy/progress.sh"
source "$repo/proxmox/api-token.sh"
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
jq -r '.variables.guests.value[].app | select(.)' "$work/plan.json" |
  while read -r app; do
    if [[ $app == probe-stopped ]]; then
      test -f "$HOMELAB_SERVICES/probe/stop.sh" || { echo "Missing probe stop script" >&2; exit 1; }
      continue
    fi
    dir=$HOMELAB_SERVICES/$app
    if [[ -f $dir/app.yml && -f $dir/compose.yml ]] || [[ ! -f $dir/app.yml && ! -f $dir/compose.yml ]]; then
      echo "Expected exactly one of app.yml or compose.yml in $dir" >&2
      exit 1
    fi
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

terraform output -json guests | jq -r 'to_entries[] | [.key,.value.id,.value.ip,.value.data_disk_gb,.value.app] | @tsv' > "$work/guests.tsv"
bash "$repo/guests/ssh.sh"
export ANSIBLE_SSH_ARGS="-F $work/guest-ssh-config"
failed=()
while read -r name _ _ data_disk_gb app <&3; do
  printf '[app]\n%s\n' "$name" > "$work/apps.ini"
  native=
  if [[ $app == probe-stopped ]]; then native=probe
  elif [[ -n $app && -f $HOMELAB_SERVICES/$app/app.yml ]]; then native=$app
  fi
  progress "Preparing $name for ${app:-stack removal}"
  ssh -F "$work/guest-ssh-config" "$name" "sudo bash -se -- $data_disk_gb $native" < "$repo/guests/prepare.sh" ||
    { failed+=("$name"); continue; }
  progress "Configuring ${app:-stopped stack} on $name"
  if [[ $app == probe-stopped ]]; then
    progress "Stopping the probe and taking its final backup on $HOMELAB_NODE"
    ssh -F "$work/guest-ssh-config" "$name" 'sudo bash -se' < "$HOMELAB_SERVICES/probe/stop.sh"
  elif [[ -n $native ]]; then
    args=()
    if [[ $app == probe ]]; then args=("$@"); fi
    ansible-playbook -i "$work/apps.ini" "$HOMELAB_SERVICES/$app/app.yml" "${args[@]}"
  else
    ansible-playbook -i "$work/apps.ini" "$repo/guests/compose.yml" -e "stack=$app"
  fi || failed+=("$name")
done 3< "$work/guests.tsv"
if (( ${#failed[@]} )); then progress "Configuring guests ${failed[*]}"; exit 1; fi
