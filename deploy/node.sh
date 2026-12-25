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
  bash "$repo/tests/check-resume.sh"
fi
jq -e --arg allowed "${ALLOW_DELETE:-}" -f "$repo/deploy/validate-plan.jq" "$work/plan.json"
templates=$(jq -c -f "$repo/images/required.jq" "$work/plan.json")
if [[ $templates != '[]' ]]; then
  progress "Checking capacity before preparing guest templates on $HOMELAB_NODE"
  python3 "$repo/deploy/capacity.py" "$work/plan.json" --prepare
  progress "Preparing guest templates on $HOMELAB_NODE"
  ANSIBLE_SSH_ARGS="-F $HOMELAB_SSH_CONFIG" ansible-playbook -i "$HOMELAB_INVENTORY" \
    "$repo/images/prepare.yml" -e "{\"template_ids\":$templates}"
fi
progress "Checking current capacity for the saved plan on $HOMELAB_NODE"
python3 "$repo/deploy/capacity.py" "$work/plan.json"
progress "Applying guest changes on $HOMELAB_NODE"
terraform apply -input=false -no-color "$work/plan"
if [[ ${TRIAL_PASS:-} == interrupt ]]; then
  progress "Simulating interruption after Terraform apply"
  exit 75
fi

terraform output -json guests | jq -r 'to_entries[] | [.key,.value.id,.value.ip,.value.data_disk_gb,.value.app] | @tsv' > "$work/guests.tsv"
if [[ -s $work/guests.tsv ]]; then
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
fi

if [[ -f platform.tf ]]; then
  terraform output -json platform > "$work/platform.json"
  if jq -e 'length > 0' "$work/platform.json" >/dev/null &&
      { [[ -z ${WORKLOAD_ONLY:-} ]] || jq -e 'any(.resource_changes[]?;
        (.address | startswith("proxmox_virtual_environment_vm.platform[")) and
        .change.actions != ["no-op"])' "$work/plan.json" >/dev/null; }; then
    progress "Preparing platform machines on $HOMELAB_NODE"
    bash "$repo/platform/prepare.sh"
  fi
fi
