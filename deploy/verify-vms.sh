#!/usr/bin/env bash
# Before continuing a shared rollout, check actual VM identity and power.
# A Terraform refresh can hide a stop that happened during bootstrap.
set -euo pipefail
tf=$1 node=$2 work=$HOMELAB_WORKDIR
[[ $node =~ ^[a-zA-Z0-9][a-zA-Z0-9-]*$ ]]
remote() {
  ssh -n -F "$HOMELAB_SSH_CONFIG" -o BatchMode=yes -o ConnectTimeout=10 \
    -o ServerAliveInterval=10 -o ServerAliveCountMax=2 "$HOMELAB_NODE" "$@"
}

if [[ $tf == --before ]]; then
  remote pvesh get "/nodes/$node/qemu" --full 1 --output-format json |
    jq -ec 'select(type == "array") | [.[] | select(.template != 1) | {vmid,status}]' > "$work/before-vms.json"
  exit
fi

# The provider can assign VM IDs at apply. Join by full resource address.
terraform -chdir="$tf" show -json |
  jq -ec --slurpfile plan "$work/plan.json" --slurpfile before "$work/before-vms.json" --arg node "$node" '
    if ($plan | length) != 1 or ($plan[0] | type) != "object" then error("Missing rollout plan") else . end |
    if ($before | length) != 1 or ($before[0] | type) != "array" then error("Missing VM preflight") else . end |
    INDEX(.values.root_module | recurse(.child_modules[]?) | .resources[]?; .address) as $state |
    [$plan[0].resource_changes[]? |
      select(.mode=="managed" and .type=="proxmox_virtual_environment_vm") |
      .change.after as $want | select($want != null and $want.template != true) |
      $state[.address].values as $vm |
      if $vm.node_name != $node or ($vm.vm_id | type) != "number" or
        ($want.vm_id != null and $want.vm_id != $vm.vm_id) or ($want.started | type) != "boolean"
      then error("Cannot match the planned VM to the applied state")
      elif $want.started == false and .change.before.started != true and
        any($before[0][]; .vmid == $vm.vm_id and .status == "running")
      then error("VM \($vm.vm_id) stopped between preflight and planning") else
        {id:$vm.vm_id, name:($want.name // $vm.name), agent:($vm.agent[0].enabled == true),
         power:(if $want.started then "running" else "stopped" end)}
      end]' > "$work/expected-vms.json"
if jq -e 'length == 0' "$work/expected-vms.json" >/dev/null; then exit 0; fi
if jq -e 'any(.[]; .power == "stopped")' "$work/expected-vms.json" >/dev/null; then
  echo "- $node has stopped VMs. Their health is unknown. Check any unexpected stops in Proxmox." |
    tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
fi

remote pvesh get "/nodes/$node/qemu" --full 1 --output-format json |
  jq -r --slurpfile expected "$work/expected-vms.json" '
    . as $live | $expected[0][] as $vm |
    [$live[] | select(.vmid == $vm.id)] |
    if length != 1 then error("VM \($vm.id) expected one live entry, got \(length)")
    elif .[0].template == 1 then error("VM \($vm.id) is a template")
    elif ($vm.name // "") != "" and .[0].name != $vm.name then error("VM \($vm.id) name differs from plan")
    elif .[0].status != $vm.power or .[0].qmpstatus != $vm.power then
      error("VM \($vm.id) expected \($vm.power), got status \(.[0].status) and QMP \(.[0].qmpstatus)")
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
