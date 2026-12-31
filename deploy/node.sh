#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$HOMELAB_WORKDIR
cd "${TF_DIR:-$repo/terraform}"
source "$repo/deploy/progress.sh"
source "$repo/proxmox/api-token.sh"
export ANSIBLE_CONFIG=$repo/proxmox/ansible.cfg
cat "${CA_BUNDLE:-/etc/ssl/certs/ca-certificates.crt}" "$PVE_CA_FILE" > "$work/ca-bundle.pem"
export SSL_CERT_FILE=$work/ca-bundle.pem

progress "Bootstrapping Proxmox on $HOMELAB_NODE"
ANSIBLE_SSH_ARGS="-o ConnectTimeout=60 -F $HOMELAB_SSH_CONFIG" ansible-playbook -i "$HOMELAB_INVENTORY" \
  "$repo/proxmox/playbooks/bootstrap-proxmox.yml"

progress "Issuing a temporary API token on $HOMELAB_NODE"
pve_token "$HOMELAB_NODE"
progress "Initializing Terraform state for $HOMELAB_NODE"
terraform init -input=false -no-color -lockfile=readonly
terraform show -json > "$work/state.json"
if jq -e '[.. | objects | select(.tainted == true and .type == "proxmox_virtual_environment_vm")] | length > 0' "$work/state.json" >/dev/null; then
  progress "Clearing a VM that was only partly created on $HOMELAB_NODE"
  python3 -B "$repo/deploy/unfinished.py" "$work/state.json"
fi
progress "Planning guest changes on $HOMELAB_NODE"
terraform plan -input=false -no-color -out="$work/plan"
terraform show -json "$work/plan" > "$work/plan.json"
if [[ ${TRIAL_PASS:-} == resume || ${RESTORED_TRIAL:-} == 1 ]]; then
  progress "Checking that Terraform state and Proxmox agree before resuming"
  bash "$repo/tests/check-resume.sh"
fi
jq -e -f "$repo/deploy/validate-plan.jq" "$work/plan.json"
templates=$(jq -c -f "$repo/images/required.jq" "$work/plan.json")
if [[ $templates != '[]' ]]; then
  progress "Checking capacity before preparing guest templates on $HOMELAB_NODE"
  python3 "$repo/deploy/capacity.py" "$work/plan.json" --prepare
  progress "Preparing guest templates on $HOMELAB_NODE"
  ANSIBLE_SSH_ARGS="-o ConnectTimeout=60 -F $HOMELAB_SSH_CONFIG" ansible-playbook -i "$HOMELAB_INVENTORY" \
    "$repo/images/prepare.yml" -e "{\"template_ids\":$templates}"
fi
progress "Checking current capacity for the saved plan on $HOMELAB_NODE"
python3 "$repo/deploy/capacity.py" "$work/plan.json"
if jq -e 'any(.resource_changes[]?; .type == "proxmox_virtual_environment_vm" and
  .mode == "managed" and .change.actions == ["delete"])' "$work/plan.json" >/dev/null; then
  progress "Taking final encrypted backups before removing workloads on $HOMELAB_NODE"
  python3 -B "$repo/deploy/retire.py" "$work/plan"
else
  progress "Applying guest changes on $HOMELAB_NODE"
  terraform apply -input=false -no-color "$work/plan"
fi
python3 "$repo/deploy/capacity.py" "$work/plan.json" --verify-growth
if [[ ${TRIAL_PASS:-} == interrupt ]]; then
  progress "Simulating interruption after Terraform apply"
  exit 75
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
