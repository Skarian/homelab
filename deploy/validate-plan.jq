def disks: [.disk[] | {interface, datastore_id, serial}] | sort_by(.interface);
def growth_only:
  .after as $new |
  (.before | disks) == ($new | disks) and
  all(.before.disk[]; . as $old | any($new.disk[];
    .interface == $old.interface and .size >= $old.size));

(.resource_changes // []) as $changes |
([$changes[] | select(.change.actions | index("delete")) | .address] - ($allowed | split(" "))) as $deletes |
[$changes[] | select(.type == "proxmox_virtual_environment_vm" and .mode != "data")] as $vms |
if any($vms[]; (.address | startswith("proxmox_virtual_environment_vm.platform[") | not) and
        (.change.after | .name == "management" or .name == "backup" or .vm_id == 9101 or .vm_id == 9102 or
          any(.tags[]?; . == "homelab-platform" or . == "guest-management" or . == "guest-backup")))
then error("Platform VM identities are reserved")
elif any($vms[]; .previous_address != null) and any($vms[]; .change.actions != ["no-op"])
then error("Move VM addresses separately from VM changes")
elif any($vms[]; .previous_address != null) and .output_changes.guests.after == {} and
     any(.output_changes.guests.before[]?; .app)
then error("Hand off managed applications and their backups before moving VM addresses")
elif any($vms[].change;
       .actions == ["update"] and (growth_only | not))
then error("Only disk growth is supported in place")
elif ($deletes | length) > 0 then error("plan deletes \($deletes)")
else true end
