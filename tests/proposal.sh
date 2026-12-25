#!/usr/bin/env bash
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/terraform/hosts" "$work"/{deploy,config}
cp terraform/*.tf terraform/.terraform.lock.hcl "$work/terraform/"
cp config/validate-hosts.jq "$work/config/"
cp deploy/proposal.sh "$work/deploy/"
cd "$work"
git init -q
git config user.name fixture
git config user.email test@example.invalid
echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":2}}' > hosts.json
echo 'invalid other root' > terraform/hosts/second.tf
git add hosts.json terraform
git commit -qm baseline
cat > terraform/hosts/first.tf <<'TF'
resource "proxmox_virtual_environment_vm" "sample" {
  name = "sample"
  node_name = var.node_name
  disk {
    interface = "scsi0"
    size = 36
    datastore_id = "homelab"
  }
  initialization {
    datastore_id = "local-lvm"
    user_account {
      username = "owner"
      keys = ["ssh-ed25519 secret-field-must-not-be-published"]
    }
  }
}
TF
git add terraform/hosts/first.tf
git commit -qm add
bash deploy/proposal.sh hosts.json "$(git rev-parse HEAD^)" "$(git rev-parse HEAD)" > proposal
jq -e '
  (.hosts | length == 1) and .hosts[0].node == "first" and
  (.hosts[0].resources[0].after |
    .name == "sample" and .disk[0].size == 36 and .initialization == [{datastore_id:"local-lvm"}]) and
  (tostring | contains("secret-field") | not)' proposal >/dev/null
echo 'Checked an offline proposal for a single changed host with a real provider plan'
