#!/usr/bin/env bash
set -euo pipefail
ssh -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" pvesh get /cluster/resources --type vm --output-format json |
  jq -e --argjson guests "$(terraform output -json guests)" '
    . as $vms | all($guests | to_entries[]; . as $g |
      [$vms[] | select(.name == ($g.value.name // $g.key)) | .vmid] == [($g.value.id | tonumber)])'
jq -e 'all((.resource_changes // [])[] | select(.type == "proxmox_virtual_environment_vm");
  .change.actions == ["no-op"])' "$HOMELAB_WORKDIR/plan.json"
