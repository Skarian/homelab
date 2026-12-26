# Whole-VM backups

The timer belongs on each standalone Proxmox host. It runs daily between
03:00 and 04:00 UTC, catches up after downtime and works without Actions.
Use `systemctl start homelab-vm-backup.service` for the same serialized
pass on demand. A pass times out after 18 hours. Inspect its journal before
retrying a failed run, including a missed run at boot before PBS was ready.
Missing success reports also need an independent deadline outside this host.

The host needs an encrypted PBS storage entry scoped to its namespace.
The playbook installs the timer from a private `vm-backup-<host>.json` in the
deployment directory. It contains `storage`, `namespace` matching the inventory
name, `recovery_fingerprint` from the separately held key, and an optional
`report` with the HTTPS `url` and generation-specific `token`. The timer
includes stopped QEMU guests. This covers VMs only. Templates and declared
`platform` VM IDs tagged `homelab-platform` are excluded. Detached disks, device paths and
excluded data disks require attention. A successful pass needs a new
encrypted configuration and all expected disk indexes for every workload.
This checks coverage. Server verification and a boot test check recovery.

## Disposable rehearsal

Run **Backup rehearsal** with **native**. A pinned Debian VM gets one
20 GiB disk on a pool made from three 12 GiB disks. The first backup uses
the installed timer with a transient trigger. A second pass follows a write.
The old VM shuts down, loses its network link and stays off. The first PBS
container and its cache exit before the new server opens the same datastore.
The recovery key survives separately in the runner's private workspace.

Recreate the same namespace and token identity to retain group ownership
when rebuilding PBS. With the source host off and its pool disabled, the
second host boots the older point on an isolated bridge using one 36 GiB
drive. The guest still sees one 20 GiB disk. Owner SSH verifies the data
and identity, and Terraform must adopt the restored VM without changes.
The source returns with the original VM, network link and backup timer
disabled. A restore under a new VM ID tests backup in the new namespace.
The test never promotes that copy or points live traffic at it.

Only a manual main run with **drive** repeats against the existing
disposable Drive fixture. The trial bypasses trash for that single marked
directory and checks its removal. If cleanup fails, use **retry_cleanup**
with the failed run number. Never enable datastore takeover until the
previous server has stopped. The live backup schedule remains unchanged
until the whole-VM path is commissioned.

## Recover a workload

The goal is one authoritative VM, one Terraform owner and a verified
backup of the recovered data. A test restore never takes over traffic.
Keep the original disks and snapshots until the owner accepts recovery.

### Make it safe to restore

1. Pause automatic Deploy and wait for running changes to finish. Record
   the source node, generation, VM ID, Terraform address, bridges, device
   bindings and backup namespace. Preserve each affected state and the
   last verified commit. Pick a completed, verified point by timestamp.
   Check its encryption fingerprint against the original host's recovery
   key. Losing the host does not change which key decrypts the backup.
2. For a takeover, **fence the source first**. If reachable, stop its
   writer cleanly, disable VM autostart and disconnect every NIC while
   preserving the MACs and bridge names. Confirm the VM is stopped. If
   unreachable, keep the original host powered off and isolated until
   you can prevent its return. Missing heartbeats alone prove nothing.
3. For a whole-host failure, stop the old backup timer and prevent
   deployments, name updates and access by the retired identity. The
   [rehearsal](../../tests/backup/vm.sh) also disables dedicated storage
   and its PBS entry. Do not disable a shared store or stop unrelated
   guests' protection for a single VM move. If PBS itself was lost,
   [recover its datastore](../../platform/README.md#encrypted-vm-backups)
   with the old server fenced before attempting a guest restore.
4. Check the destination's CPU, RAM, network and storage with the same
   reserves as a new VM. A single virtual disk must fit its destination
   pool. The number of physical drives may differ. Obtain authorized
   access to the **source** namespace and key for the restore. The
   destination's normal writer has a separate namespace.

### Prove the copy before it can serve traffic

Restore with startup disabled. For a drill, use a free VM ID. For takeover,
preserve the original ID if it is free and the intended state requires it.
Check the restored configuration before starting. Disable autostart, omit
physical devices and isolate all NICs on a bridge with no uplink or route
to the lab. Keep links down unless an isolated test peer needs access.
Never let a duplicate guest join the real network, including the tailnet.

Boot the copy. Check its filesystems, machine ID, host keys, owner login,
expected files and application data against independent evidence. Check that
changes made after the selected point are absent. If the guest agent needs
an address for a provider read, use a temporary address on the isolated
interface with no gateway. Remove it when the check finishes.

### Reconcile ownership before cutover

- **Same enrolled host and state.** Preserve the backend, resource address
  and VM ID. Refresh against the recovered VM and inspect a normal saved
  plan. The [installer rehearsal](../../tests/live/backup.sh) and two-host
  fixture reuse the original state. They require a no-change adoption.
- **Different enrolled host and state.** Each node has a separate backend.
  A `moved` block alone cannot transfer ownership between them. Prepare
  reviewed source and destination declarations while Deploy is paused.
  After fencing, [retire the source binding without destroying the VM](https://developer.hashicorp.com/terraform/language/state/remove)
  and [import the existing VM](https://developer.hashicorp.com/terraform/cli/commands/import)
  in the initialized, locked destination backend. Use the resource address
  in the destination file and the provider's `<node>/<vmid>` identifier.
  Confirm the endpoint and backend key before each operation. This is a
  reviewed recovery operation. An ordinary placement edit cannot do it.

Require a no-change plan for the restored resource before any ordinary
apply. Stop on unexpected changes, missing bindings, proposed creates,
replacements or deletes. Compare imported provider defaults and the actual
VM settings. Never approve a replacement to clear a difference. Keep
intentional network, hardware and autostart changes separate from adoption.

Before returning traffic, verify the old writer still cannot run. On an
isolated return of the old host, check its boot ID changed and the original
VM stayed stopped, without autostart or connected links. Confirm the new
host can make and verify an encrypted point in its own namespace. Review
the exact routing and startup changes, restore access once, then check
health and the next backup. Resume Deploy only after both states, Git,
the enrollment ledger and actual placement agree.
