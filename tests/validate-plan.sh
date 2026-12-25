#!/usr/bin/env bash
set -euo pipefail
plan=$(jq -n '
  {disk:[{interface:"scsi0", datastore_id:"local", size:20},
         {interface:"virtio1", datastore_id:"data", serial:"files", size:2}]} as $vm |
  {resource_changes:[{address:"vm.web", type:"proxmox_virtual_environment_vm",
    change:{actions:["update"], before:$vm, after:$vm}}]}')
validate() {
  jq ".resource_changes[0].change |= ($1)" <<< "$plan" |
    jq -e --arg allowed "${2:-}" -f deploy/validate-plan.jq
}
validate '.after.disk |= reverse'
validate '.after.disk[1].size = 3'
for change in 'del(.after.disk[1])' '.after.disk[0].size = 19' '.after.disk[1].serial = "other"' '.after.disk[1].datastore_id = "other"'; do
  if message=$(validate "$change" 2>&1); then exit 1; fi
  grep -Fq "Only disk growth" <<< "$message"
done
replace='.actions = ["delete","create"]'
if message=$(validate "$replace" vm.other 2>&1); then exit 1; fi
grep -Fq 'plan deletes ["vm.web"]' <<< "$message"
validate "$replace" vm.web

move='.resource_changes[0] |= (.previous_address = "vm.old" | .change.actions = ["no-op"])'
check_move() {
  jq "$move | $1" <<< "$plan" | jq -e --arg allowed vm.web -f deploy/validate-plan.jq
}
check_move '.'
if message=$(check_move '.output_changes.guests = {before:{web:{app:"site"}}, after:{}}' 2>&1); then exit 1; fi
grep -Fq 'Hand off managed applications' <<< "$message"
for change in '.resource_changes[0].change.actions = ["update"]' \
              '.resource_changes[0].change.actions = ["delete","create"]' \
              '.resource_changes += [.resource_changes[0] | del(.previous_address) | .address = "vm.new" | .change.actions = ["create"]]'; do
  if message=$(check_move "$change" 2>&1); then exit 1; fi
  grep -Fq 'Move VM addresses separately' <<< "$message"
done
