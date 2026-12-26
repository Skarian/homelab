# Operations

How the implemented pieces are set up and used. Status and evidence live in the
[architecture plan](architecture-plan.md#build-status).

## One-time setup

The `production` environment allows only `main`. Its one secret,
`OP_SERVICE_ACCOUNT_TOKEN`, currently reads only the `skaria.cloud` vault. The deploy
and restic passwords have been generated and their references verified. The
[disposable live trial](https://github.com/Skarian/homelab/actions/runs/49210793683)
passed through guest deployment, Drive restore and cleanup. The [second trial](https://github.com/Skarian/homelab/actions/runs/49433037461)
also triggered a separate deployment job. Physical deployment remains untested.

To copy the setup, use the item and field names below in your own vault. Set the domain in
[`config/domain`](../config/domain). GitHub can override it with `LAB_DOMAIN`, and local commands with `DOMAIN`.
Set `OP_VAULT` if the vault differs from `skaria.cloud`. Put the listed
non-secret variables in the GitHub environment.

| Service | Vault item and fields | Provider setup and GitHub variables |
| --- | --- | --- |
| Cloudflare | `cloudflare/api-token` | Worker scripts and routes, custom domains, DNS and R2 edit, bucket `homelab-recovery`. Set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`. |
| Trial tunnel | `trial-tunnel/password` | Connector token for a dedicated remotely managed tunnel. Proxy `trial.<domain>` to `<tunnel-id>.cfargotunnel.com`. Route only that hostname and path `^/$` to `http://127.0.0.1:8080`, then return `http_status:404` for everything else. |
| Terraform | `terraform/access-key-id`, `terraform/secret-access-key` | Create a private R2 bucket named `homelab-state`. Use the S3 credentials of an R2 Object Read & Write token restricted to that bucket. |
| Tailscale | `tailscale/client-id`, `tailscale/client-secret` | OAuth client with device read and key creation for both host tags. Federate `tag:ci` only for this repo's trusted workflow on main. Set `TAILSCALE_FEDERATED_CLIENT_ID`, `TAILSCALE_FEDERATED_AUDIENCE`. |
| Google Drive | `backup/rclone-config` (full config with a `gdrive` remote), `restic-password/password` | Authorize rclone once. Keep a recovery copy of the restic password. |
| Physical lab only | `github/actions-token`, `recovery/public-key`, `installer/otp`, `deploy-token/password` | Repo-scoped Actions write token, public LAN recovery key, installer one-time password and random deployment password. Keep the private key outside automation. |

The [workflow](../.github/workflows/deploy.yml) resolves these references and
publishes Worker secrets through Wrangler. GitHub's vault token stays in the
1Password steps. Public PR checks use disposable credentials.

Merge these into the existing tailnet policy instead of replacing it. Without the
optional dashboard grants below, enrolled hosts have no outbound grants. If the
policy still has the default allow-all rule, it must be narrowed first.

```jsonc
"tagOwners": { "tag:homelab": ["autogroup:admin"], "tag:homelab-test": ["autogroup:admin"], "tag:ci": ["autogroup:admin"] },
"grants": [
  { "src": ["autogroup:member"], "dst": ["tag:homelab"], "ip": ["*"] },
  { "src": ["tag:ci"], "dst": ["tag:homelab", "tag:homelab-test"], "ip": ["22", "8006"] }
],
"ssh": [
  { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:homelab"], "users": ["root"] },
  { "action": "accept", "src": ["tag:ci"], "dst": ["tag:homelab", "tag:homelab-test"], "users": ["root"] }
]
```

For [private dashboard access](../platform/README.md#private-https), enable
MagicDNS and HTTPS in the tailnet and confirm Serve works. Add the following
entries to the existing objects, substituting the owner's login. Use a
dedicated OAuth client with `auth_keys` write and only the issuer tag.
The issuer owns both appliance tags and has no network permissions.

```jsonc
"tagOwners": {
  "tag:homelab-issuer": ["autogroup:admin"],
  "tag:homelab-pdm": ["tag:homelab-issuer"],
  "tag:homelab-pbs": ["tag:homelab-issuer"],
  "tag:homelab-idp": ["tag:homelab-issuer"]
},
"grants": [
  { "src": ["owner@example.com", "tag:ci"], "dst": ["tag:homelab-pdm", "tag:homelab-pbs"], "ip": ["tcp:443"] },
  { "src": ["tag:homelab-pdm"], "dst": ["tag:homelab"], "ip": ["tcp:8006"] },
  { "src": ["tag:homelab"], "dst": ["tag:homelab-pbs"], "ip": ["tcp:443"] },
  { "src": ["owner@example.com", "tag:homelab-pdm", "tag:homelab-pbs"], "dst": ["tag:homelab-idp"], "ip": ["tcp:443"] }
]
```

The `homelab-idp` entries are only for [owner sign-in](../platform/README.md#owner-sign-in).
Leave the issuer's management UI and dynamic client registration capabilities
ungranted. The workflow manages both registrations.

## Live test

On `main`, choose **Actions → Deploy → Run workflow** and check **live_test**.
Only live tests run until you set the **repository** variable `LAB_ENABLED=true`
after configuring physical lab credentials. This enables deployments on merges
and dispatches without `live_test`. The test uses the shared provider
credentials and an ephemeral `tag:homelab-test` host. The run ID and attempt identify its Worker and hostname. Each trial gets a new
store, recovery key, rotating installer-code seed and derived deployment token. The first runner
hosts QEMU outside the tailnet. On enrollment the Worker uses the hosting job's
temporary GitHub token to dispatch a second run on main with the trial ID.
Follow the deployment link in the hosting job. The first deployment runner
stops after Terraform applies and releases its lock. A fresh runner compares
the VM ID in R2 with Proxmox and requires a no-change VM plan before resuming.
This tests a stop between stages, not a crash mid-write.

The live trial checks Proxmox login realms over Tailscale. A separate runner
outside Tailscale starts the named connector beside a disposable HTTP server.
It checks the public run ID and a synthetic admin path that returns 200 locally
and 404 through the tunnel. The DNS record persists between runs. Only the
test containers stop. A tunnel failure leaves recovery running.
The 1Password step can read the whole lab vault. Only the connector receives
the tunnel token. Rotate it if exposed. This test does not verify routing or
admin isolation for real services.

With the trial guest's daily timer stopped, the trial takes a Drive backup,
then overwrites the database record and file. It saves verified enrollment to R2,
stops the virtual Proxmox host and discards its disk. It clears the trial
Worker records, restores them closed and checks that replaying the original
install request is refused after reopening. The trial then publishes generation
2 and boots the same installer on a blank disk with a new virtual NIC.
The replacement must read the trial ID from SQLite and a file restored from
Drive. The two later edits must be gone. The hosting job reports recovery time.
The host waits for both a successful run and a verified enrollment record.
This path does not exercise the physical Worker's long-lived dispatch credential.

The test removes its guest and Drive folder on success. Each runner cleans up
its R2 exports and local VM on exit. A separate job removes the trial DNS record
and Worker after the hosting job ends, even on failure. Rerunning cleanup covers
all attempts of the same run. Both generations share the trial's own R2 state,
removed after the final guest is destroyed. After interruption, inspect the run's
`probe-…` Drive folder and `testing/probe-<run>-<attempt>/terraform.tfstate` in R2. The test
shares provider permissions with production. Only run trusted code here.

For the physical lab, open enrollment once after the initial Worker deployment.
A new or restored store stays closed until you reconcile its records.

```bash
curl -fsS -X POST -H "Authorization: Bearer $(op read op://skaria.cloud/deploy-token/password)" https://enroll.skaria.cloud/open
```

## USB image

In the dedicated vault, use a Login named `installer` with a one-time password
field named `otp`. Use a random 20-byte Base32 secret (32 characters) in
`otpauth://totp/Homelab?secret=<seed>` without extra parameters. Keep the default six digits and 30 seconds.
After rotation, run **Actions ? Deploy ? Run workflow** on `main` with default
inputs and verify publication. Keep old password-bearing images private.

Build with Docker on Linux or in Git Bash with Docker Desktop in Linux mode.

```bash
bash installer/build-iso.sh homelab-installer.iso
```

The build verifies the pinned Proxmox ISO and embeds the enrollment URL.
The rotating-code secret stays off the image.

## Onboarding a host

Automatic discovery and smallest-disk selection passed the
[real-image GitHub trial](https://github.com/Skarian/homelab/actions/runs/48691494754)
on `664bada`, including Secure Boot. Live accounts have been tested with virtual hardware only.
Tests use `enroll-test`; real machine names are chosen in Git.

Declare it in [`hosts.json`](../hosts.json) and merge:

```json
{ "node01": { "generation": 1, "alias": "delphi" } }
```

Keep `node01` permanent. To rename the machine for people, edit only `alias`
and deploy. Use a unique lowercase DNS label. This changes the Tailscale name
(`ssh root@delphi` with MagicDNS) and the Cloudflare CNAME
(`delphi.skaria.cloud`). Removing the alias restores the node ID on Tailscale
and removes the managed CNAME. Allow for DNS caching. Use the permanent
`node01.skaria.cloud` for Proxmox HTTPS, certificates and recovery records.
The status page shows the requested alias alongside the ID.
Reserve `enroll`, `home` and `backup` for enrollment, management and backups.
An address record must carry its full name as the Cloudflare comment before
Deploy can update it. Review any existing record before marking it as managed.
Aliases use `homelab-<node>` and must point at the permanent node name.

Check the Actions summary for alias warnings after verification. If Tailscale
assigns a suffix, check for a naming conflict or a stale device. Before a
reinstall, retire the old device in Tailscale after confirming its identity.
To retire a host, remove its alias and deploy while the host is still reachable.
Removing the inventory entry alone leaves its DNS and Tailscale names behind.

With multiple hosts, set `"canary_order": 1` on a low-impact first host in
`hosts.json`. Give another host a higher number if it should lead a rollout
that excludes the first. Only the lowest numbered target goes first. A
single-target change skips this selection.

Deploy checks SSH and HTTPS on every selected host before a multi-host
rollout. If the designated host is unavailable, fix that host and rerun
Deploy. A failed deployment stops the remaining hosts. The Actions summary
shows the order and results. A probe move must stop its old writer first.

Adding another host does not move a VM. Superseded enrollment records stay
available for recovery.

Before applying a VM create or update, Deploy checks the saved Terraform plan
against the host's current Proxmox API. Reserve 2 GiB of RAM for Proxmox, at
most one vCPU per logical CPU, and 10% free per datastore. Count stopped and
unmanaged guests, detached disks, templates on disk and a full disk allowance
for each snapshot. A thin pool also needs metadata usage below 90%. These are
conservative admission limits. Other tools can still change the host during
an apply. Avoid concurrent edits.

The trusted deploy job runs `python3 deploy/capacity.py plan.json` using
its temporary Terraform identity. PVE 9.2 can return a successful but empty
volume list to PVEAuditor. The guard requires Datastore.Allocate to see
detached volumes. Keep that permission away from the agent. Missing
readings, shared storage and unknown storage types block admission. Correct
the shortfall or missing reading, then plan again. The automated check runs
after storage discovery and template preparation, just before VM apply.

**VM changes on a pull request.** The VM proposal job runs Terraform without
state, lab access or secrets. It publishes sizing and placement fields only.
With `LAB_ENABLED=true`, a separate workflow on `main` checks same-repository
proposals. It reads the deployed state and queries the verified Tailscale host
with `pvesh get` over pinned SSH. It never runs pull request code. A missing
state file, stale base commit, changed generation or offline target at review
time blocks that review. Enroll and verify an empty host before adding workloads. Refresh
the PR against main if the base has moved.

Once enabled, wait for **Live capacity** on VM changes. Other PRs can skip
this workflow. Avoid requiring a path-filtered check for every PR. Exact
shortfalls stay in `homelab-state/diagnostics/capacity/<run-id>-<attempt>`
on R2. The check charges a full create for an unfamiliar resource address
and gives no credit for pending deletes. For a first clone it reserves
4 GiB plus a cloud-init drive per missing pinned template. The saved deploy
plan and fresh measurements remain authoritative, including on a manual
reconciliation. The PR supplies its own resource requests. Approval reflects
the measurements and base at review time only, and reserves no capacity.

For the first installation of the sample app with **no previous data**, add
`"initialize_backup": true` beside `"generation": 1` on its host. This permits
creating a new repository only until the first verified deployment. An existing
repository still stops initialization. Omit the flag for restores and moves.

- Keep enrolled names in Git and add exactly one new name at a time. The next new
  machine confirmed at the console claims that name. The installer reports its NIC MACs;
  no service tag, motherboard UUID or disk serial is supplied by the user.
- The Worker recognizes any recorded NIC before considering pending names. An
  existing or retired machine cannot take a new name. Missing or duplicate firmware
  identifiers do not matter; a request matching two different NIC bindings is refused.
- A new machine or replacement needs a completely blank internal disk. The installer
  checks candidates from smallest to largest before asking for the code. A full
  zero scan can take a while. USB, removable and partitioned drives are skipped.
  Check the model, serial, size and generation before typing `erase`.
- First boot records the system partition UUID. On a reinstall the installer
  requires that partition and the original Proxmox layout. A missing or duplicated
  target, extra partition, device change or write during confirmation stops the install.
  A machine enrolled without a recorded partition needs a blank disk.
- If the first boot never registered, bump the generation. The retry must match
  the confirmed disk's hardware identity and capacity. It accepts a blank disk
  or the expected installer layout. Missing or duplicate identifiers stop the retry.
  Use current media. Earlier installers cannot send the disk confirmation.
- Omit `network` for automatic installer networking. The [ISO test](https://github.com/Skarian/homelab/actions/runs/49431011496/job/152155846575)
  found `iface vmbr0 inet static` after DHCP installation. First boot now switches
  the bridge to DHCP and updates the local hostname when the lease changes.
  An explicit static network skips this step. Use stable addresses for cluster links
  if you later join these standalone nodes to a cluster.
- Reinstalling requires `generation` + 1. A generation's answer is served once; a
  failed or interrupted install also needs a new generation. Only the bound machine
  can use that reinstall authorization. Keep inventory keys stable; renaming a key
  declares a new machine, not an automatic rename of an enrolled host.

Boot the USB before or after merging the declaration. Choose automated installation.
When prompted, enter the current installer code. Check the host, generation and
disk before typing `erase`. Enter alone cancels. Confirmation expires after ten
minutes. Five consecutive bad codes across all clients lock enrollment. Reopen it and reboot the USB.
If the final response is lost, check the enrollment record before retrying.

The host installs, reboots from its
disk, registers its SSH host keys and CA, joins Tailscale with a single-use key, and
the Worker starts the deploy workflow. That workflow verifies the host, adds
`<name>.skaria.cloud`, applies the declared configuration, and retires the install
credential. Then `ssh root@<name>` works over Tailscale SSH. Over the LAN, the recovery
key logs in as root.

### Emergency login

Before physical enrollment, prepare a separate recovery vault. The one
deployment service account needs read access to the lab vault and read/write
access only to that recovery vault. [Service account permissions are
immutable](https://developer.1password.com/docs/service-accounts/get-started/).
Replacing the existing account and updating the environment secret require
owner approval. Set `RECOVERY_VAULT_ID` to the recovery vault's ID. Leave
`LAB_ENABLED` off until readiness and recovery have been checked.

The serialized Deploy job creates a Login named `Proxmox node01 generation 1`
for that host and generation. It reads the item back by ID before publishing
its salted password hash as a Worker secret. The clear password stays in
1Password and the short-lived provisioning process. A retry reuses the same
item. A new generation gets its own Login. Keep prior entries. If creation was
interrupted, retry Deploy. If a duplicate or archived item blocks deployment,
check the generation and vault history before changing anything.

The installer writes a locked password. First boot checks and reloads the
key-only SSH policy before unlocking the password for the local console and
Proxmox `root@pam` login. Use the matching generation from the enrollment
ledger. If the vault entry and host disagree, deployment stops before host
changes. Use the pinned LAN recovery key to investigate. No password is
reset on an installed machine. Rehearsals use disposable passwords and have
no recovery-vault step.

## Guests on a node

Keep management and backup separate from workload placement. See the
[platform VM instructions](../platform/README.md) for their reserved names,
resources, private listeners and how to exercise them on a disposable host.
For the private dashboards, follow the [HTTPS setup](../platform/README.md#private-https)
before enabling fleet registration or VM backups. Connect to Tailscale and
open `https://home.<domain>` or `https://backup.<domain>`. Personal services
own their own routes outside these names.

Declare VMs in `terraform/hosts/<node>.tf`. Each file shares the Terraform
settings and state of its own node. Leave `guests` empty in that node's
inventory entry. Configure owner access in the VM itself. A native VM
receives no temporary CI login, application playbook or scheduled Compose
backup. Supply your public SSH key in the VM's cloud-init configuration.
The test fixture's `owner_key` variable is provided only by the test.

Only switch hosts without managed apps. Hand over any workloads and verify
replacement backups before retiring their legacy configuration in a separate
deployment. Install and test an independent login before the move.
Match its current settings and move its address with a Terraform `moved`
block. The migration plan must change no VM. Make any edits afterward.
See the [disposable migration](../tests/proxmox/guests.tf).

For an ordinary VM, set `started = true` at creation and use
`lifecycle { ignore_changes = [started] }`. A manual stop then survives a
routine apply. Set `on_boot` according to the desired behavior on host reboot.
Check the plan for a restart when changing virtual or physical hardware.

### Attaching hardware

Read the target node's native `hardware/usb` or `hardware/pci` inventory,
network interfaces, cluster mappings and existing guest configurations first.
Include stopped VMs. Check the current driver and IOMMU group for PCI devices
on the node. USB discovery can require additional rights. Keep serial numbers
and private inventory out of Git. Use the native Terraform resource, for example

```hcl
resource "proxmox_virtual_environment_hardware_mapping_usb" "board" {
  name = "workbench-board"
  map  = [{ node = var.node_name, id = "0403:6001", path = "1-2" }]
}
```

In the VM add `usb { mapping = proxmox_virtual_environment_hardware_mapping_usb.board.name }`.
Use the actual vendor, product and physical port. Two identical devices can
share a vendor and product ID. Replacing one with the same model in the same
port is indistinguishable. For PCI use the provider's hardware mapping and
`hostpci` block. Copy the reported `iommu_group` and, when present,
`subsystem_id` as well as the PCI vendor and device IDs. Map all endpoints
in the isolated IOMMU group to one guest. Use a
known mapping name so the saved plan identifies the device before apply.

The deployment token manages mappings only under `/mapping/usb` and
`/mapping/pci`. Keep that token in trusted jobs. It can hand powerful
devices to a VM, and Proxmox itself does not enforce these plan checks.
No agent receives those privileges. Before assignment the
guard checks the destination's live ports, IDs, exclusivity, host networking
and block devices. A missing or ambiguous device blocks a new attachment.
Unplugged devices on unrelated guests can stay unplugged. The checks
reserve block devices visible to the host, including unmounted disks, and
treat PCI endpoints as exclusive. Leave upstream PCI bridges on the host.
A container with a device assignment needs a separate ownership check
before any new passthrough. Detach
from the previous guest and verify it is released before assigning it again.
The device itself does not move with a disk backup. Recheck the destination
before booting a restored VM. Leave passthrough disconnected during isolated
recovery. Test actual hotplug, reset and driver behavior on approved hardware.

Pushes that only change host VM files or service directories can reuse the
running Worker and skip verified hosts unaffected since their last deployment.
After rotating credentials or changing external settings, use **Actions >
Deploy > Run workflow** on `main` with default inputs to republish the Worker
and reconcile all enrolled hosts.

### Legacy application guests

These use `guests` under each host in `hosts.json`. Keep guest keys stable for
Terraform, runner SSH, IP lookup and backups. Edit only the guest's `alias`
to change its Proxmox name. Cloud-init may update the guest hostname on reboot.
Use the stable key in deployment scripts. VM aliases do not create DNS records.
The example below uses the rehearsal services in [tests/services](../tests/services).
To run either sample outside a rehearsal, copy its directory into `config/services`
before declaring it. Only one host can own the probe and its Drive repository.

```json
{
  "worker1": {
    "generation": 1,
    "guests": {
      "probe": { "app": "probe" },
      "sandbox": { "cores": 1, "memory_mb": 1024 }
    }
  },
  "worker2": {
    "generation": 1,
    "guests": {
      "web": {
        "alias": "athens", "app": "web",
        "data_disk": { "datastore": "local-lvm", "size_gb": 10 }
      }
    }
  }
}
```

Omit `app` for a plain Debian VM. Set `datastore` for its OS disk. On a new
plain or Compose VM, optionally set `data_disk` to mount a separate disk at
`/srv`. Pick its datastore independently. Keep that declaration unchanged.
To migrate, stop the stack, back up, restore on a fresh VM and verify before
deleting the original. Both disks belong to the VM and are deleted with it.
The mount is required at boot so a missing disk cannot silently redirect writes
to the OS disk. Restore the attachment before restarting the guest.
The probe keeps its own backup and restore path under `/var/lib`.
Native services use `config/services/<app>/app.yml`. Compose services use
`config/services/<app>/compose.yml`, one stack per VM with a health check on each service.
The web example serves files from `/srv/homelab/web` on guest loopback.
Copy any existing named volume there before upgrading this example.

In Deploy, choose `compose_backup=initialize` once for a new Drive repository.
Enabled labs back up `/srv/homelab` daily at 04:17 UTC or with `compose_backup=backup`.
Running containers stop during capture. Allow runner space for one archive.
Snapshots are retained until manually removed. To restore before adding `app`,
use a fresh guest with the same ID, the runner SSH config, rclone and Restic credentials,
and `RESTIC_REPOSITORY=rclone:gdrive:homelab/compose HOMELAB_NODE=<source-node> bash backups/compose-data.sh restore web`.

## Moving the probe

Keep the sample in `config/services/probe` on both sides of the move.
Enroll the destination first. In one PR, change the source
probe's `app` to `probe-stopped` and declare `"probe": {"app": "probe"}` under
the destination's `guests`. Leave `initialize_backup` off on the destination.
The source stops its service and timer and takes a final backup. It keeps
the VM and moves the old data aside to `/var/lib/homelab-probe.retired-<timestamp>`.
These copies use disk space until removed manually. If the source fails,
the destination waits.

For an admin check over Tailscale, run
`ssh root@app.probe.skaria.cloud 'curl -fsS "http://$(homelab-ip probe):8080/"'`.
The node asks the guest agent for its current IPv4 address on each check.
DNS switches after the whole destination deploy passes, including the HTTP check.
Allow for downtime during setup and DNS propagation. The record TTL is 60 seconds.
The [live rehearsal](https://github.com/Skarian/homelab/actions/runs/49771413873)
took 16 min 28 s from the stop command to the first verified read. Verify the new SSH key
against the destination's enrollment record. A changed guest lease still
requires refreshing any IP-based firewall rules and runner SSH config.
Retiring the last writer leaves the DNS record pointing at its former host.

To roll back, swap the two app values in another PR. The returning host
restores from Drive, including writes accepted on the destination. If the
destination never restored a database, stopping it skips the final backup.
Do not manually start either service.
An unreachable source blocks the move. The tested disaster recovery path
is to reinstall the same host at a new generation and restore from Drive.

## Two-host rehearsal

In **Actions → Proxmox integration → Run workflow**, select **move** to run
the probe transfer instead of the Compose test. The runner creates two
independent Proxmox installations. It withholds the test backup password
and checks that a failed final backup leaves the source data intact with
the writer and timer disabled. It restores the password, retries the backup
and sends the repository without its data packs. The
target must fail to restore and stay offline before the source restarts.
The trial writes a new record, stops the source again and repeats the transfer
with all files. It then moves back after a new write on the destination.
Each node checks its own guest. The [live move](https://github.com/Skarian/homelab/actions/runs/49771413873)
also checked DNS cutover. Unexpected host loss is a separate recovery test.

## Additional storage

Bootstrap reads unpartitioned internal drives end to end. A nonzero byte or read
error leaves the disk alone. Large scans can take hours. Blank drives extend the
host's `homelab` LVM group. Its `guests` thin pool uses 90% of the group. The
remaining extents provide space for metadata and repairs. The OS disk stays separate.

Set `datastore_id = "homelab"` in a native Terraform disk block to use the pool.
Legacy guest declarations use `datastore: homelab`. Increasing
that disk's size can use space from several drives. The guest sees one disk.
Check the filesystem size after growing it. A lost member can cost the whole
pool. Restore from an independent backup before resuming service.

If a run stops with a missing or foreign volume group, check `pvs`, `vgs -o +vg_tags`
and `lvs -a -o +devices` before reconnecting any missing drives. A physical volume
left without a group after an interrupted addition is preserved for inspection.
An end-to-end scan of a very large drive can exceed the Actions job limit.

Existing ext4 drives labeled `homelab-data` remain separate. Bootstrap remounts them
by UUID after reinstall. Rebuild the USB before using this feature. Older images
can erase a smaller data disk. Reinstalling still erases everything on the
confirmed OS disk, including any guests on its local storage.

## Watching progress

Follow **Publish enrollment and deploy** in Actions. The summary shows UTC stages
through DNS, Proxmox, Terraform, guest access, service checks, backup, restore and
cleanup. Use the first failed stage and exit code even if recovery also failed.

The authenticated Worker `/hosts` response shows the last contact, current phase
(register, download, install, network, connect or confirm) and last failure with its count.
The installer error tail stays private. On the host, see `journalctl -u homelab-enroll`
and `/var/lib/homelab-enroll/installer.err`. Without a network the host cannot report.

Live trials save the first observed error per phase and exit code in private R2
under `homelab-recovery/diagnostics/<run-id>-<attempt>/`. On failure the runner
also tries to save the latest enrollment status, node inventory and guest service
journals there. These files survive trial cleanup. Delete them after diagnosis.
A hard stop can prevent final collection. If the entire workflow stops,
run `bash tests/live/cleanup.sh RUN_ID-ATTEMPT` with the same Cloudflare
credentials, account ID, zone ID and DOMAIN. Check Drive and R2 separately.

Open `https://enroll.skaria.cloud/status` as `lab`. Derive the read-only password
locally in Bash with 1Password unlocked. Never enter the deploy token in a browser.

```bash
token=$(op read op://skaria.cloud/deploy-token/password) &&
  printf '%s' "$token:status" | sha256sum | cut -d' ' -f1
unset token
```

The page refreshes every 15 seconds. “Answered” means waiting for first boot.
Compare the requested commit with the last verified commit and follow the
Actions link for detailed logs. A hard stop can leave the last stage on screen.
Verification describes the last deployment check, not continuous health.

The daily backup job reports its result directly to the Worker. A failure keeps
the last successful time visible. After 48 hours without a report, the page
shows the backup as overdue and flags any prior failure. Check `journalctl -u homelab-backup` on
the guest to distinguish a backup failure from a lost report. The guest token
can report only for that host and install generation.

## Recovery

- **Deploy from a laptop:** disable the Deploy workflow, wait for any running job to
  finish, export the [deploy job's provider settings](../.github/workflows/deploy.yml)
  and `ENROLL_URL`, join the tailnet, run `deploy/hosts.sh`, then re-enable the workflow.
- **Enrollment records:** each deployment saves an export to R2 (`enroll/`). Durable
  Objects also keep 30 days of point-in-time recovery. To restore, POST the export to
  `/import`, compare its generations with `hosts.json`, then POST `/open`.
  Records now use `host:<name>` and include discovered `macs`; old serial-keyed trial
  exports must be reconciled before opening enrollment, never treated as an empty lab.
- **All NICs replaced** — power off the old host and retire its verified Tailscale device.
  Leave all old NICs behind, including USB adapters. Keep the same `hosts.json` key, set
  `replace_generation` to its current generation and increase `generation` by one.
  The first confirmed machine with new network cards claims the sole pending name.
  Remove `replace_generation` after enrollment to allow future reinstalls.
  A single retired NIC blocks enrollment even alongside a new one.
- **Terraform state:** use the pinned Terraform CLI with `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY` from the Terraform vault item. Set `AWS_ENDPOINT_URL_S3` to
  `https://<account-id>.r2.cloudflarestorage.com`. For example, run
  `terraform -chdir=terraform init -reconfigure -backend-config=key=production/worker1/terraform.tfstate`.
  Use the enrolled name. Migrate any existing `production/terraform.tfstate`
  to its owner's key before enabling deployments. Live tests use a separate key.
  If a job dies, confirm the writer is gone and inspect outstanding Proxmox tasks
  before running `terraform -chdir=terraform force-unlock <lock-id>`.
  Deployment exports are in `homelab-recovery/terraform/<host>/`. Save the current state
  privately with `state pull` before restoring. Compare lineage, serial and actual
  VMs, then use `state push <snapshot>` and inspect the plan before resuming.
  Rewinding the serial requires an intentional `-force`. Restoring state does
  not restore disks or undo completed Proxmox operations.
- **Application data:** a fresh guest restores the latest `probe` snapshot before
  starting the app. A wrong path, unreadable repository or missing snapshot stops
  recovery. Check the repository and password before retrying. The snapshot covers
  SQLite and `/var/lib/homelab-probe/files`.
