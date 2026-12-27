def disks: [.disk[] | {interface, datastore_id, serial}] | sort_by(.interface);
def growth_only:
  .after as $new |
  (.before | disks) == ($new | disks) and
  all(.before.disk[]; . as $old | any($new.disk[];
    .interface == $old.interface and .size >= $old.size));

def console_pool: type == "string" and test("^homelab-console(/|$)");
def membership: .type == "proxmox_virtual_environment_pool_membership";
# Removing this specific link withdraws console access. The VM and pool stay.
def withdrawal:
  membership and .provider_name == "registry.terraform.io/bpg/proxmox" and
  .change.actions == ["delete"] and (.change.before |
    .pool_id == "homelab-console" and .type == "vm" and (.vm_id | type) == "number" and
    .id == "homelab-console/vm/\(.vm_id)");

# A direct removal of a workload is retired by node.sh before apply.
# A replacement and a missing moved block must never look like retirement.
def retirement($changes):
  .mode == "managed" and .type == "proxmox_virtual_environment_vm" and
  .provider_name == "registry.terraform.io/bpg/proxmox" and
  (.address | startswith("proxmox_virtual_environment_vm.platform[") | not) and
  .change.actions == ["delete"] and .change.after == null and
  (.change.before as $vm | $vm |
    (.node_name | type == "string" and length > 0) and (.name | type == "string" and length > 0) and
    (.vm_id | type == "number" and . >= 100 and . <= 999999999 and . == floor) and
    ([9001,9002,9003,9101,9102] | index($vm.vm_id) == null) and
    .name != "management" and .name != "backup" and (.protection | not) and (.template | not) and
    all(.tags[]?; . != "homelab-platform" and . != "homelab-restore") and
    all($changes[] | select(.type == "proxmox_virtual_environment_vm" and (.change.actions | index("create")));
        .change.after.name != $vm.name and .change.after.vm_id != $vm.vm_id));

(.resource_changes // []) as $changes |
[$changes[] | select(.change.actions | index("delete")) |
  select(withdrawal or retirement($changes) | not) | .address] as $deletes |
[$changes[] | select(.type == "proxmox_virtual_environment_vm" and .mode != "data")] as $vms |
if any($vms[]; (.address | startswith("proxmox_virtual_environment_vm.platform[") | not) and
        (.change.after | .name == "management" or .name == "backup" or .vm_id == 9101 or .vm_id == 9102 or
          any(.tags[]?; . == "homelab-platform" or . == "homelab-restore" or . == "guest-management" or . == "guest-backup")))
then error("Platform VM identities are reserved")
elif any($vms[]; (.change.after.pool_id | console_pool) and
       ((.address | startswith("proxmox_virtual_environment_vm.platform[")) or
        .change.before.pool_id != .change.after.pool_id))
then error("Use separate pool membership for workload consoles")
elif any($changes[]; .mode == "managed" and (.change.after.pool_id | console_pool) and
       (.type == "proxmox_virtual_environment_pool" or
        (membership and (.change.after |
          .pool_id != "homelab-console" or (.vm_id | type) != "number" or .vm_id == 9101 or .vm_id == 9102))))
then error("Reserve the guest console pool for known workload IDs")
elif any($vms[]; .previous_address != null) and any($vms[]; .change.actions != ["no-op"])
then error("Move VM addresses separately from VM changes")
elif any(.output_changes.guests.before[]?, .prior_state.values.outputs.guests.value[]?; .app)
then error("Hand off managed applications and their backups before moving VM addresses")
elif any($vms[].change;
       .actions == ["update"] and (growth_only | not))
then error("Only disk growth is supported in place")
elif any($vms[].change; .actions == ["update"] and
       ([.before.disk[].size] | add) != ([.after.disk[].size] | add) and
       (.before.disk | map(del(.size)) | sort_by(.interface)) !=
       (.after.disk | map(del(.size)) | sort_by(.interface)))
then error("Separate disk growth from disk option changes")
elif ($deletes | length) > 0 then error("plan deletes \($deletes)")
else true end
