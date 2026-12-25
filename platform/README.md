# Platform VMs

In [platform.tf](../terraform/platform.tf) set the two `node` fields to stable
enrolled host names. Both start at `null`, so an empty lab boots without
depending on either service. Use one host for both or pick a different host
for each. Keep the VM names and IDs reserved for these roles on every host.

| VM | ID | Initial disk | Purpose |
| --- | --- | --- | --- |
| management | 9101 | 24 GiB | Proxmox Datacenter Manager |
| backup | 9102 | 32 + 64 GiB | Proxmox Backup Server and an independent persistent cache |

Terraform clones Debian 13 template 9003 on demand. The same saved-plan
capacity and deletion checks apply to these VMs and workloads. Placement
changes create and destroy resources in separate states. A move requires a
fenced original, a tested rebuild and explicit retirement. Never let two
backup servers open the same repository.

On a full deployment the host verifies the VM ID, name, running state,
cloud-init result and guest host key before Ansible connects. A stopped
platform VM stays stopped and is skipped. Start it explicitly to resume
reconciliation. Platform setup runs after workload configuration. A failed
setup prevents marking the host verified and stops the multi-host rollout.
An ordinary change confined to a verified host's workload file skips this
access when the platform resources have no changes.

The base playbook installs the two native services and their web UIs and enables
their daily maintenance timers. It blocks direct network connections to
8443 and 8007 before either proxy starts. Loopback still works. Installing
the packages alone provides no remote access, certificates for custom
domains, single sign-on or working backup destination.

The monthly review compares the server, UI and backup client pins against
the corresponding Proxmox package indexes. Review and update the pins
together. Deployment refuses to downgrade an independently upgraded server.

The **Private management and backup** test provisions both VMs on a disposable
host, checks the private HTTPS endpoints and denied LAN connections, reboots
both guests, checks a second deploy and destroys the local Terraform state.
It uses no lab account.

## Native fleet access

The optional `LAB_PLATFORM=true` step uses the verified SSH sessions from
a full deployment. It runs only for the physical lab on trusted main. It
requires connectivity from management to the enrolled hosts on port 8006
and the recovery vault writer. Keep it disabled until both are ready.
The agent uses native APIs. It never needs to invoke commissioning itself.

| Credential | Intended use | Effective permissions |
| --- | --- | --- |
| `operations@pdm!agent` | Agent reads the fleet | `ResourceAuditor` at `/resource` |
| `homelab-agent@pve!gN` | Agent reads a node directly | `PVEAuditor` |
| `homelab-pdm@pve!gN` | PDM connects to an enrolled host | `PVEAuditor`, `VM.PowerMgmt` and `Sys.PowerMgmt` |
| `Proxmox management console` | Owner recovery in the VM console or dashboard | `root@pam` with SSH password login disabled |

Grant the agent access only to the reader credentials. Never share the vault
writer, management console login, backing PDM tokens or deployment credentials.
No agent power privileges or `Sys.Modify` are granted. USB enumeration may
require `Sys.Modify` on PVE. Even without propagation it permits datacenter
writes. Leave that decision to the owner.

Use `GET /api2/json/resources/list?max-age=0` to find a VM. A cached result
can survive a disconnect. Confirm the chosen host through
`GET /api2/json/pve/remotes/{id}/nodes` and require the expected online node.
Use its native PVE endpoints `/nodes/{node}/status`, `/storage`, `/disks/list`,
`/disks/lvmthin`, `/hardware/pci`, `/network` and `/qemu/{vmid}/config` under
the node for placement details. Check pending settings as well as current
ones. Missing evidence means unknown capacity. Terraform checks again
immediately before applying.

The recovery vault stores each node token once per generation, the dashboard
reader by VM machine ID and a stable console login. The management VM can be
rebuilt from the same enrolled nodes with a fresh reader. Before issuing
a one-time token, the deployment reserves a login in the recovery vault.
An interrupted run can replace only a token marked with that pending
login's ID. Completed logins are read back and verified. A different token,
an edited reservation or a foreign remote stops registration.

Enrollment dispatches run the full fleet. A push reaching a joined host
before that dispatch also includes management. Ordinary workload changes
skip registration. After restarting a stopped dashboard, run a full Deploy.
Retire decommissioned remotes explicitly after fencing the old host.
