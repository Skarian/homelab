#!/usr/bin/env bash
set -euo pipefail
# A pinned template missing from the preview would block the first VM on a host.
PYTHONPATH=deploy python3 -B - <<'PY'
from capacity import PINNED_TEMPLATES
from pathlib import Path
import re
ids = {int(re.search(r"^id: (\d+)", f.read_text()).group(1))
       for f in Path("images").glob("*/template.yml")}
assert ids == PINNED_TEMPLATES
PY
plan=$(jq -n '
  {disk:[{interface:"scsi0", datastore_id:"local", size:20},
         {interface:"virtio1", datastore_id:"data", serial:"files", size:2}]} as $vm |
  {resource_changes:[{address:"vm.web", type:"proxmox_virtual_environment_vm",
    change:{actions:["update"], before:$vm, after:$vm}}]}')
validate() {
  jq ".resource_changes[0].change |= ($1)" <<< "$plan" |
    jq -e -f deploy/validate-plan.jq
}
validate '.after.disk |= reverse'
validate '.after.disk[1].size = 3'
validate '(.before.pool_id,.after.pool_id) = "homelab-console"'
if message=$(validate '.after.pool_id = "homelab-console"' 2>&1); then exit 1; fi
grep -Fq 'Use separate pool membership' <<< "$message"
console() {
  jq -n '{pool_id:"homelab-console", type:"vm", vm_id:300, id:"homelab-console/vm/300"} as $member |
    {resource_changes:[{mode:"managed",type:"proxmox_virtual_environment_pool_membership",
       provider_name:"registry.terraform.io/bpg/proxmox", address:"membership.console",
       change:{actions:["create"], after:$member}}]}' |
    jq ".resource_changes[0] |= ($1)" | jq -e -f deploy/validate-plan.jq
}
console '.'
withdraw='.change |= {actions:["delete"],before:.after,after:null}'
console "$withdraw"
for bad in '.change.after.vm_id=9101' '.change.after.vm_id=9102' 'del(.change.after.vm_id)' \
           '.change.after.pool_id="homelab-console/nested"' '.type="proxmox_virtual_environment_pool"' \
           "$withdraw | .change.before.pool_id=\"other\"" "$withdraw | .change.before.type=\"storage\"" \
           "$withdraw | .type=\"proxmox_virtual_environment_vm\"" "$withdraw | .change.actions=[\"delete\",\"create\"]"; do
  if message=$(console "$bad" 2>&1); then exit 1; fi
  grep -Eq 'Reserve the guest console pool|plan deletes' <<< "$message"
done
for field in '.after.name="management"' '.after.vm_id=9102' '.after.tags=["homelab-platform"]' '.after.tags=["guest-management"]'; do
  if message=$(validate "$field" 2>&1); then exit 1; fi
  grep -Fq "Platform VM identities are reserved" <<< "$message"
done
for change in 'del(.after.disk[1])' '.after.disk[0].size = 19' '.after.disk[1].serial = "other"' '.after.disk[1].datastore_id = "other"'; do
  if message=$(validate "$change" 2>&1); then exit 1; fi
  grep -Fq "Only disk growth" <<< "$message"
done
validate '.after.disk[0].cache = "none"'
if message=$(validate '.after.disk[1].size = 3 | .after.disk[0].cache = "none"' 2>&1); then exit 1; fi
grep -Fq 'Separate disk growth' <<< "$message"
replace='.actions = ["delete","create"]'
if message=$(validate "$replace" 2>&1); then exit 1; fi
grep -Fq 'plan deletes ["vm.web"]' <<< "$message"
retirement() {
  jq -n '{name:"sandbox",vm_id:300,node_name:"first",protection:false,template:false,tags:["guest-sandbox"]} as $vm |
    {resource_changes:[{mode:"managed",type:"proxmox_virtual_environment_vm",provider_name:"registry.terraform.io/bpg/proxmox",
      address:"proxmox_virtual_environment_vm.workload",change:{actions:["delete"],before:$vm,after:null}}]}' |
    jq "$1" | jq -e -f deploy/validate-plan.jq
}
retirement '.'
for field in '.vm_id=9102' '.vm_id=9001' '.template=true' '.protection=true' '.tags=["homelab-platform"]' \
             '.name="management"' '.name="backup"' '.vm_id=null'; do
  if retirement ".resource_changes[0].change.before |= ($field)" 2>/dev/null; then exit 1; fi
done
for bad in '.resource_changes[0].provider_name="other"' '.resource_changes[0].change.actions=["create","delete"]' \
           '.resource_changes[0].address="proxmox_virtual_environment_vm.platform[\"other\"]"' \
           '.resource_changes += [.resource_changes[0] | .change={actions:["create"],after:.change.before}]'; do
  if retirement "$bad" 2>/dev/null; then exit 1; fi
done

templates=$(jq -n '
  def clone($id; $node): {type:"proxmox_virtual_environment_vm",
    change:{actions:["create"],after:{node_name:"pve1",clone:[{vm_id:$id,node_name:$node}]}}};
  {resource_changes:[
    clone(1;null), clone(2;""), clone(3;"pve1"), clone(4;"other"),
    (clone(5;"pve1") | .change.actions=["no-op"]),
    (clone(6;"") | .change.after_unknown.clone=[{node_name:true}]),
    (clone(8;"") | .change.after_unknown.clone=true),
    (clone(9;"") | .change.after.clone=[]),
    (clone(7;"") | .change.actions=["delete","create"]), clone(7;null)
  ]}' | jq -c -f images/required.jq)
[[ $templates == '[1,2,3,7]' ]]

move='.resource_changes[0] |= (.previous_address = "vm.old" | .change.actions = ["no-op"])'
check_move() {
  jq "$move | $1" <<< "$plan" | jq -e -f deploy/validate-plan.jq
}
check_move '.'
if message=$(check_move '.output_changes.guests = {before:{web:{app:"site"}}, after:{}}' 2>&1); then exit 1; fi
grep -Fq 'Hand off managed applications' <<< "$message"
if message=$(jq '.prior_state.values.outputs.guests.value = {web:{app:"site"}}' <<< "$plan" |
    jq -e -f deploy/validate-plan.jq 2>&1); then exit 1; fi
grep -Fq 'Hand off managed applications' <<< "$message"
for change in '.resource_changes[0].change.actions = ["update"]' \
              '.resource_changes[0].change.actions = ["delete","create"]' \
              '.resource_changes += [.resource_changes[0] | del(.previous_address) | .address = "vm.new" | .change.actions = ["create"]]'; do
  if message=$(check_move "$change" 2>&1); then exit 1; fi
  grep -Fq 'Move VM addresses separately' <<< "$message"
done
