# Platform VMs

In [platform.tf](../terraform/platform.tf) set the two `node` fields to stable
enrolled host names. Both start at `null`, so an empty lab boots without
depending on either service. Use one host for both or pick a different host
for each. Keep the VM names and IDs reserved for these roles on every host.

| VM | ID | Initial disk | Purpose |
| --- | --- | --- | --- |
| management | 9101 | 24 GiB | Proxmox Datacenter Manager |
| backup | 9102 | 96 GiB | Proxmox Backup Server including space for a bounded cache |

Terraform clones Debian 13 template 9003 on demand. The same saved-plan
capacity and deletion checks apply to these VMs and workloads. Placement
changes create and destroy resources in separate states. A move requires a
fenced original, a tested rebuild and explicit retirement. Never let two
backup servers open the same repository.

On a full deployment the host verifies the VM ID, name, running state,
cloud-init result and guest host key before Ansible connects. A stopped
platform VM stays stopped. Start it explicitly to resume reconciliation.
An ordinary change confined to a verified host's workload file skips this
access when the platform resources have no changes.

The base playbook installs the two native services separately and enables
their daily maintenance timers. It blocks direct network connections to
8443 and 8007 before either proxy starts. Loopback still works. Installing
the packages alone provides no remote access, certificates for custom
domains, single sign-on, fleet registration or working backup destination.

The **Private management and backup** test provisions both VMs on a disposable
host, checks the private HTTPS endpoints and denied LAN connections, reboots
both guests, checks a second deploy and destroys the local Terraform state.
It uses no lab account.
