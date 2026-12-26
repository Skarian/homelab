#!/usr/bin/env bash
# Before continuing a shared rollout, check actual VM identity and power.
# Keep the desired power from the saved plan, including intentional stops.
set -euo pipefail
tf=$1 node=$2 work=$HOMELAB_WORKDIR
[[ $node =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*$ ]]
remote() {
  ssh -n -F "$HOMELAB_SSH_CONFIG" -o BatchMode=yes -o ConnectTimeout=10 \
    -o ServerAliveInterval=10 -o ServerAliveCountMax=2 "$HOMELAB_NODE" "$@"
}

# The provider can assign VM IDs at apply. Join by full resource address.
terraform -chdir="$tf" show -json |
  jq -ec --slurpfile plan "$work/plan.json" --arg node "$node" '
    if ($plan | length) != 1 or ($plan[0] | type) != "object" then error("Missing rollout plan") else . end |
    INDEX(.values.root_module | recurse(.child_modules[]?) | .resources[]?; .address) as $state |
    [$plan[0].resource_changes[]? |
      select(.mode=="managed" and .type=="proxmox_virtual_environment_vm") |
      .change.after as $want | select($want != null and $want.template != true) |
      $state[.address].values as $vm |
      if $vm.node_name != $node or ($vm.vm_id | type) != "number" or
        ($want.vm_id != null and $want.vm_id != $vm.vm_id) or ($want.started | type) != "boolean"
      then error("Cannot match the planned VM to the applied state") else
        {id:$vm.vm_id, name:($want.name // $vm.name), agent:($vm.agent[0].enabled == true),
         power:(if $want.started then "running" else "stopped" end)}
      end]' > "$work/expected-vms.json"
if jq -e 'length == 0' "$work/expected-vms.json" >/dev/null; then exit 0; fi

remote pvesh get "/nodes/$node/qemu" --full 1 --output-format json |
  jq -r --slurpfile expected "$work/expected-vms.json" '
    . as $live | $expected[0][] as $vm |
    [$live[] | select(.vmid == $vm.id and .template != 1 and
      (($vm.name // "") == "" or .name == $vm.name) and
      .status == $vm.power and .qmpstatus == $vm.power)] |
    if length != 1 then error("VM \($vm.id) did not match its planned identity or power")
    elif $vm.power == "running" and $vm.agent then $vm.id else empty end' > "$work/agents"

while read -r id; do
  [[ $id =~ ^[0-9]+$ ]]
  deadline=$((SECONDS + 180))
  until remote qm guest cmd "$id" ping >/dev/null; do
    if (( SECONDS >= deadline )); then echo "VM $id guest agent did not respond" >&2; exit 1; fi
    sleep 5
  done
done < "$work/agents"
echo "Verified the planned VM power states and enabled guest agents on $node"
