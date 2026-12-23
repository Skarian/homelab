def disks: [.disk[] | {interface, datastore_id, serial}] | sort_by(.interface);
def growth_only:
  .after as $new |
  (.before | disks) == ($new | disks) and
  all(.before.disk[]; . as $old | any($new.disk[];
    .interface == $old.interface and .size >= $old.size));

(.resource_changes // []) as $changes |
([$changes[] | select(.change.actions | index("delete")) | .address] - ($allowed | split(" "))) as $deletes |
if any($changes[] | select(.type == "proxmox_virtual_environment_vm") | .change;
       .actions == ["update"] and (growth_only | not))
then error("Only disk growth is supported in place")
elif ($deletes | length) > 0 then error("plan deletes \($deletes)")
else true end
