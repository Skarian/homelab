#!/usr/bin/env bash
set -euo pipefail
# The replacement must adopt the original VM in the original backend. Do not
# accept an empty plan or a refresh that intends to recreate it.
jq -e '
  [.resource_changes[]? | select(.mode=="managed")] |
  length==1 and (.[0] |
    .address=="proxmox_virtual_environment_vm.delphi" and .change.actions==["no-op"] and
    .change.after.vm_id==302 and .change.after.name=="delphi")
' "$HOMELAB_WORKDIR/plan.json"
ssh -n -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" pvesh get /cluster/resources --type vm --output-format json |
  jq -e '[.[] | select(.template != 1) | [.vmid,.name,.status]] == [[302,"delphi","running"]]'
