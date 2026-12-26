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
