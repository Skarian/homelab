# Platform VMs

In `terraform/placement.tf`, set `management` and `backup` in `locals`
`placement` from `null` to enrolled host names such as `"kitchen"`. All
current labs use `terraform/placement.tf`, while older pre-split versions with
inline `node =` settings remain untouched. Both roles start at `null`, so an
empty lab boots without depending on either service. Use one host for both or
pick a different host for each. Keep the VM names and IDs reserved for these
roles on every host.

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
reconciliation. Platform setup runs after Terraform applies the VM plan. A failed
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

## Private HTTPS

Turn on each switch below with [`homelab feature enable`](../docs/cli.md#turn-on-features).
It checks what the feature needs, runs the full Deploy and puts the switch
back if that Deploy fails.

The optional `LAB_DASHBOARDS=true` step serves PDM at `https://home.<domain>`
and PBS at `https://backup.<domain>`. Both use native DNS-01 certificates.
Tailscale Serve forwards raw TCP 443 to the VM's loopback listener. Direct
connections to ports 8443 and 8007 remain blocked. No public proxy, Funnel,
wildcard hostname or workload route is involved. The public DNS records
contain tailnet IPs. Certificate transparency logs will contain the names.

Before enabling this on trusted main, review what `homelab init` configured.

1. Setup saves the exact MagicDNS suffix in `PLATFORM_TAILNET`. The
   dedicated client in `dashboards/client-id` and `dashboards/client-secret`
   can create auth keys via the [issuer tag](../docs/operations.md#tailscale-access)
   for `tag:homelab-pdm` and
   `tag:homelab-pbs`. The client stays on the runner.
   Each new VM receives a single-use, ten-minute join key for its own tag.
2. The proposed rules give the owner and `tag:ci` TCP 443 to both appliances. They allow
   `tag:homelab-pdm` to reach `tag:homelab` on TCP 8006, and `tag:homelab` to
   reach `tag:homelab-pbs` on TCP 443. Avoid broader matching grants. Check
   with a non-owner device and verify a tagged appliance cannot initiate
   other connections. Keep the enrollment test tag separate.
3. Setup saves the approved Let's Encrypt agreement URL in `ACME_TERMS`,
   the contact in `dashboards/email` and a dedicated Cloudflare DNS edit
   token limited to the lab zone in
   `dashboards/dns-token`. This token remains on both appliances for renewal.
   It can edit all DNS records in the zone, including enrollment and host
   names. Only proceed if both VMs can be trusted with this permission.
   The separate deployment credential manages A records on the runner.
4. Verify recovery vault access and run a full Deploy. The initial login
   is `root@pam` with the corresponding `Proxmox management console` or
   `Proxmox backup console` login. Keep these available for recovery.

The deploy checks an existing appliance's hostname, tag and tailnet,
rejects unrelated listeners or ACME settings and tests the candidate's
HTTPS login before changing DNS. It accepts only records bearing the
expected ownership comment. It then tests DNS and login again. If a name
is already claimed, inspect the existing device, grants and records.
Fence the previous VM and retire its old tailnet identity before a rebuild.
Disable access explicitly in the tailnet when retiring an appliance.
Clearing a deploy variable alone does not revoke an existing listener.
After rotating the certificate token, run a full Deploy to update native
renewal settings on both VMs. Check the certificate and renewal logs too.

## Owner sign-in

Enable `LAB_SSO=true` only after private HTTPS works. Keep the owner on
an untagged Tailscale device. `homelab feature enable sso` asks you to approve
the issuer grant, MagicDNS and HTTPS settings before it deploys. If you set
the variable yourself, run `homelab init --review-policy` first. Verify the owner’s Tailscale email claim matches
`dashboards/owner` in the lab vault. For a login such as `alice@github` or
`alice@passkey`, the claim and the dashboard user end in the issuer's name,
for example `alice@github.homelab-idp.<tailnet>.ts.net`. This identity receives administrator access in PDM and read-only
`Audit` access in PBS. Management controls the issuer and can impersonate
its users. Use the separate `Proxmox backup console` login (`root@pam`)
for changes to backups, retention and permissions. Keep API tokens off
the owner accounts. Setup rejects a token or an unexpected grant.
Review email ownership before transferring an address or changing the
tailnet account. Automatic user creation stays off.

1. Run a full Deploy. The management VM runs a pinned, experimental
   [tsidp](https://github.com/tailscale/tsidp) as a separate system user.
   It registers `homelab-idp.<MagicDNS suffix>` with an independent tag and
   one-time join key. Both appliances need MagicDNS and trusted HTTPS to
   this name. Only management sees both OpenID client registrations.
2. Open `https://home.<domain>` or `https://backup.<domain>` and select
   `tailscale` as the login realm. The system issues separate stable
   `Proxmox management OpenID client` and `Proxmox backup OpenID client`
   logins in the recovery vault. Each accepts only its exact dashboard
   origin. The registration file name contains `funnel` in this release,
   even for private clients. No Funnel, dynamic registration or public
   login endpoint is enabled.
3. Verify the owner can see resources, a second identity is denied, and
   `root@pam` still works. Native API tokens, backup timers and recovery
   logins work without the issuer. If management is unavailable, use
   the independent backup console login. The appliances do not supply
   identity for personal applications.

The deploy compares the issuer's public key on the tailnet with the
local signing key's public half. The optional localhost listener gives
local callers client administration rights and stays off. Before moving
management, fence the old VM and retire
both its management and issuer devices. Retain the vault logins. If an
attempt registered a suffixed name like `homelab-idp-1`, retire that
device too. Stop `homelab-idp` on the **new** VM, move its failed
`/var/lib/homelab-idp` state aside and rerun Deploy. Reusing that
state preserves the unwanted name even with a new join key.
After a rebuild, check both callback origins and log in again. The new issuer
has a fresh signing key. An unknown realm, different client, extra user
or changed owner stops setup. Disable the old login and remove its grants
explicitly before transferring ownership. A disabled deploy flag alone
does not revoke an existing session or remove an installed service.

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
| `homelab-pdm@pve!gN` | PDM connects to an enrolled host | `PVEAuditor`, `VM.PowerMgmt` and `Sys.PowerMgmt`, plus `VM.Console` in `homelab-console` only |
| `Proxmox management console` | Owner recovery in the VM console or dashboard | `root@pam` with SSH password login disabled |

Every Deploy also gives each host a read-only `Proxmox <host>
homelab-agent@pve!g<generation>` login with the `PVEAuditor` role. It needs
no management VM and no platform setting.

Grant the agent access only to the reader credentials. Never share the vault
writer, management console login, backing PDM tokens or deployment credentials.
No agent power privileges or `Sys.Modify` are granted. USB enumeration may
require `Sys.Modify` on PVE. Even without propagation it permits datacenter
writes. Leave that decision to the owner.

### Open a workload console

The first full PDM registration creates an empty Proxmox resource pool
named `homelab-console` on each host. Wait until the host is registered
and the VM ID is known. For an existing VM named `delphi`, add a separate
membership in its host's Terraform file and review the plan.

```hcl
resource "proxmox_virtual_environment_pool_membership" "delphi_console" {
  pool_id = "homelab-console"
  vm_id   = proxmox_virtual_environment_vm.delphi.vm_id
}
```

Use the actual VM resource address. In PDM select the VM and open
**Console**. The guest controls login. Membership gives the PDM connection
interactive access, including the boot screen. Keep the two platform VMs,
storage and subpools out. If the guest already belongs to another pool,
use SSH or the host's interface. Neither reader gets a console.

To withdraw access for new sessions, remove just the membership block.
Check the plan deletes only that link, then verify the console is refused.
Other deletions still require approval. Avoid setting `pool_id` directly
on the VM. The [pinned provider](https://github.com/bpg/terraform-provider-proxmox/blob/v0.91.0/proxmoxtf/resource/vm/vm.go#L1292-L1299)
ignores clearing that field, which can leave access in place.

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

### Owner-requested power

Use PDM for interactive power controls. For an agent-assisted change,
first inspect the online node with the reader and report the exact VM
or the complete impact of shutting down or rebooting a host. Include
running guests, stopped guests that might start at boot, and placement
of management and backup. Check for active backup jobs on the node and
on PBS. Only dispatch on the owner's explicit instruction for this action
and target. A shared GitHub login cannot distinguish an agent from its
owner. Leave the reader read-only.

The optional **Requested power action** workflow is off by default. It
requires the repository variables `LAB_ENABLED`, `LAB_PLATFORM` and
`LAB_POWER` set to `true` and a
fresh dispatch by the repository owner on `main`. Keep the production
environment restricted to that branch. The runner uses the existing
generation-specific PDM connection token on the target host. No agent
needs a copy. It takes the same deployment lock as Deploy.

Use the [CLI](../docs/cli.md) to read the current generation and inventory.
For host power it includes every non-template VM and container, including
stopped ones. `onboot1` means a guest starts at boot. Proxmox can force
off an unresponsive guest during host shutdown.

```sh
homelab vm stop delphi --host node01 --dry-run
homelab vm start 202 --host node01 --dry-run
homelab host reboot node02 --dry-run
```

Review the output. With explicit owner approval, repeat the appropriate
command with `--confirm TOKEN` in place of `--dry-run`, or omit both flags
to confirm interactively. A confirmation ties the request to the
inventory for 15 minutes including queue time. Workflow inputs are public.
The digest avoids posting names directly and does not keep inventory secret.
The job checks the declared and enrolled generation, node CA, guest IDs,
names, states, locks, pending edits and active PVE tasks. Enrollment records
the issue time before sending the command. Another dispatch for that host
must have a later timestamp, even after a timeout or an enrollment import.
If the job failed before sending, inspect again and prepare a fresh request.
If submission started, check the private Proxmox task log first.

The VM path checks the task result and actual state. A reboot needs a
new VM process. Check guest readiness separately. For a host, success
means Proxmox **accepted** the request. Confirm a shutdown through the
offline alert, or confirm a reboot with fresh uptime and a recovery
report. An unreachable host alone cannot prove a clean shutdown. Use
the physical power button to bring it back. The workflow offers no force-stop
command and does not suppress alerts.

## Encrypted VM backups

Keep `LAB_VM_BACKUP` unset until the backup VM has a trusted private
`https://backup.<domain>` endpoint on port 443, the recovery vault writer
is available, and any older application backups have been handed off. This switch
is independent of PDM. A full Deploy installs a non-root rclone service
inside PBS and attaches the same datastore to each selected host in its own
namespace. Scoped workload pushes leave existing backup timers running.

Only the trusted commissioning step and the backup VM receive the dedicated
`vm-backup/rclone-config`. Use a separate Google OAuth project with
`drive.file` scope and a refresh token. Never reuse the demonstration
or staging credentials. The console login's original 1Password item ID names
the remote directory `homelab-vm-<item-id>`. Preserve that item and record
its ID in the recovery inventory. Recreating it changes the path. The
S3 endpoint listens on loopback, uses TLS and requires authentication.
PBS stores its bounded cache on a dedicated 64 GiB volume. This appliance
is the exception to the single-disk workload layout.

1. On an authorized first setup, run `homelab feature enable vm-backup`. It
   sets `LAB_VM_BACKUP` and runs Deploy with `backup_setup=initialize`. That
   mode fills an empty location and refuses one that already holds backups.
   With a working datastore it changes nothing. A regular deployment verifies
   the existing store. It refuses a missing or unrelated directory.
2. Check the encrypted backup jobs on each node using the
   [timer and recovery procedure](../backups/vm/README.md). The first
   deployment registers a reporting deadline for hosts with workloads.
   Backup success needs a new encrypted point on every workload. Templates
   and the two declared platform VMs are excluded.
3. PBS verifies on Saturday and garbage collects on Sunday at 13:00 in the
   server's time zone. No snapshot pruning policy is enabled. Review Drive
   usage including trash before selecting a retention policy. Never purge
   unrelated files or empty the entire account's trash.

For a rebuild, leave the old server off and prevent it from restarting.
Confirm no earlier instance can write. Preserve the console login and every
`Proxmox backup key <host>` item. After the new VM, address and trusted
certificate are in place, run Deploy with `backup_setup=recover-fenced`.
This is the only mode allowed to override an existing datastore writer
marker. Every bridge startup checks the remote writer against the local
machine ID. A retired VM with a different ID cannot restart its bridge.
This check cannot stop an already running writer or distinguish a cloned
machine ID. Fence the old VM first and disable autostart on the old host.
A fresh PBS issues new token values with the same per-host identities.
Verify the old snapshots and boot a disconnected restore before retiring
the previous VM. A missing or mismatched recovery key stops attachment.
Each PVE generation has its own `Proxmox backup writer <host> <PBS machine ID> g<N>`
login. On reinstallation Deploy verifies the prior writer against its vault
item before replacing the token. PBS sees the same group owner, so old
restore points stay accessible with the original encryption key. A stale
generation, missing prior item or foreign token stops the change. For a
permanent retirement, revoke the host token and its ACL after fencing the
host. Keep its namespace and key until its restore points can expire.

The private platform CI fixture uses a completely local object directory,
temporary vault entries and a pinned test certificate over an SSH tunnel.
It does not exercise OAuth, public certificate renewal or the tailnet.
