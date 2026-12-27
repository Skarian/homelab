#!/usr/bin/env bash
set -euo pipefail
review_modules=$PWD/deploy
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/terraform/hosts" "$work"/{deploy,config}
cp terraform/*.tf terraform/.terraform.lock.hcl "$work/terraform/"
cp config/validate-hosts.jq "$work/config/"
cp deploy/{proposal.sh,validate-plan.jq} "$work/deploy/"
cd "$work"
git init -q
git config user.name fixture
git config user.email test@example.invalid
echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":2}}' > hosts.json
echo 'invalid other root' > terraform/hosts/second.tf
git add hosts.json terraform
git commit -qm baseline
cat > terraform/hosts/first.tf <<'TF'
resource "proxmox_virtual_environment_hardware_mapping_usb" "board" {
  name = "board"
  map = [{
    node = var.node_name
    id = "0403:6001"
    path = "1-2"
    comment = "secret-field-comment"
  }]
}
resource "proxmox_virtual_environment_vm" "sample" {
  name = "sample"
  node_name = var.node_name
  usb { mapping = proxmox_virtual_environment_hardware_mapping_usb.board.name }
  network_device { bridge = "vmbr0" }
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
  (.hosts[0].resources | map(.after) | any(.map == [{id:"0403:6001",path:"1-2",node:"first",iommu_group:null,subsystem_id:null}])) and
  (.hosts[0].resources[] | select(.type=="proxmox_virtual_environment_vm") | .after |
    .usb[0].mapping == "board" and .network_device[0].bridge=="vmbr0" and
    .name == "sample" and .disk[0].size == 36 and .disk[0].aio == "io_uring" and .initialization == [{datastore_id:"local-lvm"}]) and
  (tostring | contains("secret-field") | not)' proposal >/dev/null
echo 'Checked an offline proposal for a single changed host with a real provider plan'
cat > terraform/hosts/second.tf <<'TF'
resource "proxmox_virtual_environment_vm" "example" {
  name = "example"
  node_name = var.node_name
  clone { vm_id = 9001 }
  disk {
    interface = "scsi0"
    size = 20
    datastore_id = "local-lvm"
  }
  initialization { datastore_id = "local-lvm" }
}
TF
echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":2,"alias":"saturn"}}' > hosts.json
git add hosts.json terraform
git commit -qm inventory
bash deploy/proposal.sh hosts.json "$(git rev-parse HEAD^)" "$(git rev-parse HEAD)" > both
jq -e '
  (.hosts | map(.node) == ["first","second"]) and
  (.hosts[1].resources[0].after | .clone[0].vm_id==9001 and .disk[0].size==20 and
    .initialization[0].datastore_id=="local-lvm")' both >/dev/null
echo 'Checked shared changes against both host files'
PYTHONPATH="$review_modules" python3 -B - <<'PY'
import json
from pathlib import Path
from review import first_guest

first_guest(json.loads(Path("both").read_text())["hosts"][1])
print("The provider's first local clone can be declared before enrollment")
PY

# A host without a workload file can own infrastructure.
rm terraform/hosts/{first,second}.tf
sed -i '/management .*node = null/s/node = null/node = "first"/; /backup .*node = null/s/node = null/node = "second"/' terraform/platform.tf
git add terraform
git commit -qm placement
bash deploy/proposal.sh hosts.json "$(git rev-parse HEAD^)" "$(git rev-parse HEAD)" > split
jq -e '
  [.hosts[] | .node as $host | .resources[] | select(.after.clone[0].vm_id == 9003) |
    [$host,.after.node_name,.after.name,.after.vm_id,(.after.disk | map(.size) | sort)]] ==
  [["first","first","management",9101,[24]],["second","second","backup",9102,[32,64]]]' split >/dev/null
echo 'Checked independent platform placement including an otherwise empty host'
