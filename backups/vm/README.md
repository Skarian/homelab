# Whole-VM backups

The timer belongs on each standalone Proxmox host. It runs daily between
03:00 and 04:00 UTC, catches up after downtime and works without Actions.
Deploy starts the first pass as soon as the timer is installed.
Use `systemctl start homelab-vm-backup.service` for the same serialized
pass on demand. A pass times out after 18 hours. One VM that hangs cannot
use the time held for the others. The host keeps an unsent report in
`/var/lib/homelab` and retries it, also after systemd kills a pass. A VM with
`args`, `hookscript`, `cicustom` or a mounted ISO is saved but reported as
failed, because the restore below refuses it. Inspect the journal before
retrying a failed run, including a missed run at boot before PBS was ready.
Missing success reports also need an independent deadline outside this host.

The host needs an encrypted PBS storage entry scoped to its namespace.
The playbook installs the timer from a private `vm-backup-<host>.json` in the
deployment directory. It contains `storage`, `namespace` matching the inventory
name, `recovery_fingerprint` from the separately held key, and an optional
`report` with the HTTPS `url` and generation-specific `token`. The timer
includes stopped QEMU guests. This covers VMs only. Templates and declared
`platform` VM IDs tagged `homelab-platform` are excluded. A stopped, isolated
`restore-<id>` copy tagged only `homelab-restore` is also excluded. Detached disks, device paths and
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
disabled. A second recovery uses the agent workflow's real host code and
checks removal of temporary credentials, passthrough and network isolation.
The fixture then reconnects only its own isolated bridge, boots the new ID
and tests backup in the new namespace. No live traffic reaches this copy.

Only a manual main run with **drive** repeats against the existing
disposable Drive fixture. The trial bypasses trash for that single marked
directory and checks its removal. If cleanup fails, use **retry_cleanup**
with the failed run number. Never enable datastore takeover until the
previous server has stopped. The live backup schedule remains unchanged
until the whole-VM path is commissioned.

## Agent recovery

Keep policy, workflow code and Terraform in Git. Use the enrollment Worker's
private Durable Object for the most recent 512 backup, retirement and restore
entries. The list is bounded and survives normal deploys. It stays out of
enrollment exports and imports so stale restores cannot be replayed.
PBS is authoritative for which points still exist. Never paste private
history, vault material, full resource plans or logs into a public PR.

After commissioning the dashboards, monitoring and VM backups, run a full
Deploy to register each source namespace and install the timer. An authorized
agent can prepare a request with [scoped CLI access](../../docs/cli.md#agent-access).
These examples use the sample source `first` and destination `second`.

```sh
homelab backup history
homelab backup list --source first --vm 302
homelab backup restore 302 --source first --snapshot vm/302/2026-12-23T02:32:41Z --to second --id 402 --storage local-lvm --prepare
```

Check the exact snapshot, destination, unused VM ID and datastore against
Git and live inventory. The CLI looks up the destination generation.
`--dry-run` only previews the request. `--prepare` saves it for one hour.
The owner uses `homelab backup approve REQUEST_ID` to review and dispatch.
Only the random request ID goes to GitHub. For a direct interactive
restore as the owner, omit `--prepare`. The operations credential alone
cannot start a restore. A fresh owner dispatch on protected `main` claims the request
once under the Deploy lock. The runner reads the source writer and existing
encryption key from 1Password. Only the enrolled destination receives those
values over host-key-pinned SSH. A host administrator can see source access
while the temporary storage registration exists. Use trusted hosts only.

The action checks the encrypted point, disk coverage, free ID and the same
live CPU, RAM and storage budgets as Deploy. It creates a stopped copy
named `restore-402` in this example. Autostart is off. The copy has no
network adapters or physical devices. It does not replace the source, edit
Terraform or take over services. Use the private history again to check
`isolated` and the GitHub run ID. If it says `running` after an interrupted
job or `unconfirmed`, inspect the destination VM and any `recover-<request>`
storage first. A host-side systemd job can finish after Actions disconnects.
Verify credential cleanup before retrying. Never submit a second request
without checking the first. A missing PBS or lost vault key requires
[server recovery](../../platform/README.md#encrypted-vm-backups) first.

For a drill, inspect or boot only in isolation. Record the checks privately
and remove the scratch copy when authorized. For a real cutover, continue
below. A restored OS carries the original guest's secrets and identities.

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
