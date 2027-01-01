# Operations

Start with the [first-host walkthrough](first-host.md) for the order of
operations and what the disposable tests cover.

## One-time setup

Start with `homelab doctor` from any folder. No local Git clone is required.
For account checks alone, use `homelab doctor --providers`. Run
[`homelab init`](credentials.md) to create a new public `github.com` personal
config repository (default `homelab-config`, containing neutral
`config/domain`, trial-only `config/tunnels.json`, `terraform/placement.tf`,
empty `{}` `hosts.json`, `README.md` and 13 thin caller workflows pinned to
one exact upstream Git SHA in `Skarian/homelab`) or link an existing owned
repository, optionally save `{repo, id}` in
`~/.config/homelab/repository.json`, and create or reuse credentials. You add
your own VM Terraform files later. On a second computer, run
`homelab connect [OWNER/REPO]` (uses GitHub only) to verify and optionally
save the repository. Use `homelab credentials rotate --dry-run` to preview a
rotation. The table below describes the settings setup manages. Keep the
first-time `homelab preflight` and `homelab activate` steps separate.

The `production` environment allows only `main` and stays on your own
repository. Its one secret, `OP_SERVICE_ACCOUNT_TOKEN`, needs read access to
the lab vault. The
[disposable timer rehearsal](https://github.com/Skarian/homelab/actions/runs/51859567818)
restored an encrypted VM from Google Drive after replacing its host and PBS
cache. This was a small test on virtual hardware. The physical lab also
needs a separate recovery vault as described below.

On a new config repository the wizard asks you to choose your Cloudflare
domain and sets the authoritative GitHub repository variable `LAB_DOMAIN`.
New repositories leave [`config/domain`](../config/domain) neutral, while
legacy local checkouts using `config/domain` remain supported. For scoped
clients, see [agent access](cli.md#agent-access). Production jobs use
`OP_VAULT`, defaulting to the lab domain. Pass `--repo owner/name` or set
`HOMELAB_REPO` to override the remembered repository for one command. Keep the
listed non-secret service settings in the GitHub environment and use
repository variables for switches evaluated before a job enters that
environment.

| Service | Vault item and fields | Provider setup and GitHub variables |
| --- | --- | --- |
| Cloudflare | `cloudflare/api-token` | Worker scripts and routes, custom domains, DNS and R2 edit, bucket `homelab-recovery`. Set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`. |
| Managed tunnels | `cloudflare/tunnels-token` | Dedicated API token for [tunnel provisioning](#cloudflare-tunnels) with Cloudflare Tunnel Write on this account and DNS Edit on this zone. The old `trial-tunnel/password` is needed only for live tests during migration. |
| Terraform | `terraform/access-key-id`, `terraform/secret-access-key` | Create a private R2 bucket named `homelab-state`. Use the S3 credentials of an R2 Object Read & Write token restricted to that bucket. |
| Tailscale | `tailscale/client-id`, `tailscale/client-secret` | OAuth client with device read and key creation for both host tags. Federate `tag:ci` only for this repo's trusted workflow on main. Set `TAILSCALE_FEDERATED_CLIENT_ID`, `TAILSCALE_FEDERATED_AUDIENCE`. |
| Rehearsal Drive | `backup/rclone-config` | Use a `gdrive` remote for disposable trials only. Keep the production backup grant separate. |
| VM backup server | `vm-backup/rclone-config` | Configure the dedicated project and scoped token described in [Encrypted VM backups](../platform/README.md#encrypted-vm-backups). |
| Physical lab only | `github/actions-token`, `recovery/public-key`, `installer/otp`, `deploy-token/password` | Repo-scoped Actions write token, public LAN recovery key, installer one-time password and random deployment password. The private key stays in the recovery vault. |

The [workflow](../.github/workflows/deploy.yml) resolves these references and
publishes Worker secrets through Wrangler. GitHub's vault token stays in the
1Password steps. Public PR checks use disposable credentials.

### Tailscale access

`homelab init` checks the connected tailnet and [proposes the missing
changes](credentials.md#where-the-owner-is-involved). The enrollment
client can request the production or test tag individually because
[each tag explicitly owns itself](https://tailscale.com/docs/features/tags).
The dashboard client holds only `tag:homelab-issuer`. That tag owns
`tag:homelab-pdm` and `tag:homelab-pbs` and, with SSO, `tag:homelab-idp`.
Setup gives the issuer itself no network grants.

| Source | Destination | Access setup adds |
| --- | --- | --- |
| Selected owner | `tag:homelab` | TCP 22 and 8006 plus root Tailscale SSH |
| `tag:ci` | `tag:homelab` and `tag:homelab-test` | TCP 22 and 8006 plus root Tailscale SSH |
| Owner and `tag:ci` | Both dashboard tags | TCP 443 |
| `tag:homelab-pdm` | `tag:homelab` | TCP 8006 |
| `tag:homelab` | `tag:homelab-pbs` | TCP 443 |
| Owner and both dashboard tags, with SSO | `tag:homelab-idp` | TCP 443 |

Setup [validates the complete policy and checks its version before saving](https://tailscale.com/api#tag/acl).
It reads the policy back after saving. Review existing grants and SSH access
separately. A wildcard rule can already allow personal devices, guests or
runners to reach each other. Setup warns about the default allow-all rule
and keeps it to avoid cutting off other devices. Narrow it before relying
on isolation. Staging requires a separate [restricted service](staging.md).
If the policy uses an external source of truth, apply the displayed additions
there. A policy with no explicit network rules needs a baseline before adding
the first grant.

`homelab init --review-policy` reviews drift, including settings for
[owner sign-in](../platform/README.md#owner-sign-in) when `LAB_SSO=true`.
That flow can enable tailnet-wide MagicDNS and HTTPS after approval.
Leave the issuer administration UI and dynamic client registration
ungranted. Deploy manages both registrations.

## Cloudflare tunnels

The **Deploy → public-tunnel** job on trusted main reads
[config/tunnels.json](../config/tunnels.json). [deploy/tunnels.py](../deploy/tunnels.py)
calls the [Cloudflare API](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel-api/)
to create missing remotely managed tunnels, set ordered ingress rules, and
create or repair proxied CNAMEs. It compares before writing, serializes
runs and reads back the result. A second run should report no changes.
Only `trial` is declared initially. A live test reconciles just that tunnel
and fetches its connector token for the temporary `cloudflared` container.
The connector provides the connection. The API job owns the tunnel itself.

1. `homelab init` issues the management token. `homelab preflight` reconciles
   only the dedicated trial route, even with `LAB_TUNNELS` off. For an
   unmarked legacy CNAME, it checks that the exact two ingress rules and
   hostname match, then offers to save the tunnel UUID under `trial` in
   `CLOUDFLARE_TUNNEL_IDS`. The runner rechecks before making changes.
   Preflight refuses to replace a different route or withdraw a record.
   The tunnel and proxied DNS record persist after the disposable connector exits.
   Other legacy tunnels need an explicit ID pin in the production environment.
   Check the routes first. A pin in the full reconciliation mode permits
   replacing that tunnel’s complete configuration.
2. Set the repository variable `LAB_TUNNELS=plan`. Dispatch **Deploy** on main
   with `tunnels_only` to check all declarations without touching hosts,
   enrollment or backups. This switch is independent of `LAB_ENABLED`.
   Check the plan before enabling
   writes with `LAB_TUNNELS=true`. Pushes and normal dispatches then apply
   all declarations. Manual live tests without a preflight receipt use the legacy
   connector when reconciliation is off or in plan mode. There is no fallback after managed reconciliation fails.
3. Use a unique key for each tunnel and list its public hostnames in native
   ingress order with a final `http_status:404`. Keep secrets out of Git.
   Each service owner runs its own connector. To withdraw a route, remove
   its hostname while keeping the tunnel declared. The job withdraws only
   matching, marked CNAMEs after updating ingress. To retire all routes,
   leave only the 404 entry and deploy it. The PR check rejects removal
   of a key with live hostnames. Deploy also checks the zone for orphaned
   marked records in case a previous withdrawal failed. Restore the key
   with the 404 entry and rerun before removing it in a second PR. That
   last step relinquishes control and leaves the tunnel itself in place.
   Remove any matching ID pin then too. Unrelated account tunnels stay
   untouched. Repeat `tunnels_only` to confirm zero further writes.
   A route-only push skips hosts with a verified baseline. Bundling a
   route change with a VM edit preserves the host scope of that edit.

`home` and `backup` use private Tailscale addresses and Serve. The enrollment
Worker uses a custom domain. Interactive staging uses a private Tailscale
service. None requires a public tunnel.

## Live test

`homelab preflight` starts and follows the live test on the approved
commit. You can also dispatch **Deploy** from `main` with **live_test**
selected when testing an existing installation. For a new lab, the
separate `homelab activate` command authorizes an enrollment-only
deployment before turning on future `main` deployments. It verifies the
closed gate before setting the **repository** variable `LAB_ENABLED=true`.
The test uses the shared provider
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

A disposable PBS gateway receives the test Drive credential on the parent
runner. The QEMU host reaches it over pinned SSH. The timer backs up a running
Debian VM with a database and marker file, reports the result to enrollment
and stops. The trial changes both records, shuts down the guest, removes
the first PBS and cache, saves enrollment to R2 and discards the first host.
The trial restores enrollment closed, reopens it and checks that the old
NIC cannot claim a new generation.

The second installer boots with a different NIC and a blank disk. While
the callback waits, the parent checks that the join key is gone and
enrollment is disabled. It reboots the empty QEMU host once over pinned
loopback SSH, leaving the virtual USB attached. A new boot ID and the same
Tailscale device ID and IP must return before the restore can start.

A fresh PBS retrieves the encrypted VM and restores its original ID behind an
isolated bridge. The owner login, machine ID, keys, SQLite integrity and
saved contents must match. The two later edits must be absent. Only then
can the callback check private SSH and HTTPS through the tailnet and
compare the restored VM with the previous Terraform state. Both the
interrupted apply and its resume require a no-change plan on the
replacement. The test uses a temporary GitHub dispatch token.

After the final destroy, the callback checks for empty state and removes
`testing/lab-<run>-<attempt>/terraform.tfstate`. Every runner removes its
R2 exports on exit. A fresh job removes trial DNS and the Worker, then
checks that the state key and lock are absent. If the parent failed, it
can remove only its own unlocked trial state. Inspect a remaining lock
and the callback before intervening. The
parent checks the owner marker, deletes only its own `homelab-pbs-…`
Drive folder and verifies removal. If interrupted, inspect the logs
for the exact folder and state key. Use **Backup rehearsal** with
`retry_cleanup` and the completed parent run ID to retry Drive cleanup.
These jobs can access real providers. Run only trusted main code.

For interactive inspection of a restored backup on disposable infrastructure,
see [Interactive backup rehearsal](staging.md).

## Enrollment controls

Deploy the current Worker first. From any folder on a linked operator computer
(or with `--repo owner/name`), run the following before opening the gate.

```sh
homelab enrollment status
homelab enrollment open --dry-run
```

Compare the domain and declared and recorded generations with the intended
inventory. A new or restored store stays closed until you reconcile its
records. If a previously installed machine appears to be new, stop and
recover its records. Run `homelab enrollment open` only after approval.
Use `homelab enrollment close` after the install. Both recheck the result.
Keep deployment credentials out of shell arguments and chat.

The gate is global and stays open after a claim. A served generation
cannot be claimed again. Reopening after lockout resets failed attempts
and preserves code replay protection. Closing invalidates any outstanding
install grant. It cannot undo an install answer, network access or a disk
erase already authorized. Disabling Deploy alone leaves the Worker online.

## USB image

The installer-only build stays isolated with no lab configuration inside. Use
the same generic ISO on Windows or macOS, including Apple Silicon. The
installer boots an x86-64 Proxmox **target**. The operator computer only
downloads the image and writes a USB drive.

```sh
homelab usb download
```

The CLI verifies the downloaded ISO automatically. To recheck a file, run
`homelab usb verify homelab-installer.iso`. Stop on a mismatch. See the
[installer build and release instructions](../installer/README.md) for
the source and the separate test image.

After approval, open [balenaEtcher](https://etcher.io/), choose **Flash
from file** and select the verified ISO. Choose the intended USB drive by
model and capacity, check it again and flash. **This erases that USB drive.**
Wait for validation and eject it. Decline any OS offer to format the result.

At boot, enter `example.com` or `https://enroll.example.com`, substituting
your own lab. Compare the displayed HTTPS origin with `homelab enrollment
status` on your trusted computer. Type `no` to edit, press Enter to cancel,
or type `yes` to send network card addresses. DHCP can already be active.
The installer checks TLS and follows no redirects. A different domain can
have a valid TLS certificate too. Never give a code to an unexpected site,
a support person or an agent.

The public image has no lab address, enrollment credential or network key.
Anyone knowing the address can query readiness. With an eligible target,
five failed code attempts can lock enrollment. An attacker who obtains
a live code while enrollment is open could claim an eligible machine.
The server checks the code, host reservation, recovery record and GitHub
dispatch before issuing a short-lived grant. The typed `erase` protects
the local disk. The server authenticates the grant separately. A different
secret in the install answer authorizes first boot and the single-use
Tailscale key. Protect that answer and first-boot logs.

Guided setup creates `installer/otp` in the lab vault with a random
20-byte Base32 secret and default six-digit, 30-second codes. After
rotation verify Worker publication. Keep old password-bearing images private.

## Onboarding a host

Automatic discovery and smallest-disk selection passed the
[real-image GitHub trial](https://github.com/Skarian/homelab/actions/runs/48691494754)
on `664bada`, including Secure Boot. Live accounts have been tested with virtual
hardware only. Tests use `enroll-test`, while real machine names are declared
in Git.

Run `homelab host add node01` to open a public pull request adding one new
host to [`hosts.json`](../hosts.json) against `main`, then review and merge
it on GitHub. This works for both your first host and day-two additions after
activation. Once merged to `main` on an active lab, wait for Deploy to finish,
check `homelab enrollment status`, open enrollment with
`homelab enrollment open` when ready and follow health with `homelab status`
and `homelab health --live`.

```json
{ "node01": { "generation": 1, "alias": "studio" } }
```

Keep `node01` permanent. To rename the machine for people, edit only `alias`
and deploy. Use a unique lowercase DNS label. This changes the Tailscale name
(`ssh root@studio` with MagicDNS) and the Cloudflare CNAME
(`studio.example.com`). Removing the alias restores the node ID on Tailscale
and removes the managed CNAME. Allow for DNS caching. Use the permanent
`node01.example.com` for Proxmox HTTPS, certificates and recovery records.
The status page shows the requested alias alongside the ID.
Reserve `enroll`, `home`, `management`, `trial` and `backup` for platform access and tests.
An address record must carry its full name as the Cloudflare comment before
Deploy can update it. Review any existing record before marking it as managed.
Aliases use `homelab-<node>` and must point at the permanent node name.

Check the Actions summary for alias warnings after verification. If Tailscale
assigns a suffix, check for a naming conflict or a stale device. Before a
reinstall, retire the old device in Tailscale after confirming its identity.
To retire a host, remove its alias and deploy while the host is still reachable.
Removing the inventory entry alone leaves its DNS and Tailscale names behind.

When only `terraform/hosts/<node>.tf` files changed since each host’s verified
deployment, one push can update multiple hosts concurrently. Each host has
its own preflight, state lock, plan, capacity check, apply and verification.
Failure on one leaves the others running. GitHub still reports failure for
the run. Two VMs on one host share a plan and apply. Separate pushes queue
in order to protect shared deployment state and recovery credentials.

A shared change, a full dispatch, a new enrollment or an uncertain previous
deployment uses the conservative path. If two or more targets need this
rollout, Deploy checks all their SSH and HTTPS endpoints and captures VM
power before mutation. It automatically prefers hosts without the two
platform machines, then fewer running VMs, fewer total VMs and finally
host name. No canary declaration is required. Existing positive unique
`canary_order` values still take precedence for shared rollouts. A missing
explicitly designated first host stops that rollout. Remove old preferences
to use automatic selection. A single target needs no selection.

An unexpected stop between
that check and the Terraform plan blocks rollout. After each apply, Deploy
rechecks access and compares VM IDs, names and power states with the plan,
including on a no-change retry. It pings enabled agents on running VMs.
The summary flags stopped VMs as unverified. A VM already off at preflight
stays off with `ignore_changes = [started]`. Check the Proxmox task log to
distinguish a deliberate stop from an earlier crash. Application health
stays inside the guest. A failed shared check leaves later hosts untouched. Fix the
first failure in the Actions summary and rerun Deploy.

Adding another host does not move a VM. Superseded enrollment records stay
available for recovery.

### Delete a workload

Remove the VM from its host Terraform file and review the deletion in Git.
For a rename use a `moved` block. To hand off ownership without deleting data,
use Terraform's `removed` block with `destroy = false`. A workload removal
on a commissioned host with `LAB_VM_BACKUP=true` triggers a graceful shutdown
and a fresh encrypted backup. Deploy records the namespace and point in
[private history](../backups/vm/README.md#agent-recovery) before applying
the saved plan. The PR sizing check has no live Terraform backend and cannot
authorize a deletion. A VM already removed from the host has no live disk to
capture. Keep the old VM online or stopped until Deploy retires it.

All removals in a host plan need a confirmed encrypted point first.
Unresolved snapshots, detached disks, incomplete coverage, protection, a
wrong host or VM, and failed backup or history writes stop the delete.
A stopped VM may stay stopped after a failure. Check its status before
retrying. A `prepared` history entry confirms the backup only. `deleted`
means the apply succeeded. On interruption or `unconfirmed` inspect Proxmox
and Terraform before retrying. The final backup uses normal PBS retention.

If a Deploy stops while it creates a VM, for example because the network
drops, deploy again. The next Deploy deletes the half-made VM and creates
it again, but only if Proxmox's history proves that it never started.
Otherwise it stops, keeps the VM and names it in the private log. It also
stops if a VM you made by hand already has the name of a new one.

This applies only to direct workload deletes. Replacements, recreating
the same name or ID during a removal, template and platform deletes, disk
shrink, detach and moves still stop. Other destructive resource changes
stop too, except withdrawing a known guest console membership. Removing
a host inventory entry does not delete its VMs.

### Capacity and VM changes

Before applying a VM create or update, Deploy checks the saved Terraform plan
against the host's current Proxmox API. Reserve 2 GiB of RAM for Proxmox, at
most one vCPU per logical CPU, and 10% free per datastore. Count stopped and
unmanaged guests, detached disks, templates on disk and a full disk allowance
for each snapshot. A thin pool also needs metadata usage below 90%. These are
conservative admission limits. Other tools can still change the host during
an apply. Avoid concurrent edits.

See the [complete allocation policy and worked example](resource-policy.md)
for the CPU, RAM, image, storage, snapshot and hardware checks.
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
time blocks that review for existing hosts. Refresh the PR against main
if the base has moved.

Once enabled, wait for **Live capacity** on VM changes. Other PRs can skip
this workflow. Avoid requiring a path-filtered check for every PR. Exact
shortfalls stay in `homelab-state/diagnostics/capacity/<run-id>-<attempt>`
on R2. Read them with `homelab logs --run <run-id> --r2` using the run ID
of **Live capacity**. The check charges a full create for an unfamiliar resource address
and gives no credit for pending deletes. For a first clone it reserves
4 GiB plus a cloud-init drive per missing pinned template. The saved deploy
plan and fresh measurements remain authoritative, including on a manual
reconciliation. The PR supplies its own resource requests. Approval reflects
the measurements and base at review time only, and reserves no capacity.

### First VM on enrollment

To avoid a second PR, add the generation-one host and its
`terraform/hosts/<name>.tf` together. Use one ordinary VM from a pinned
local template, `local-lvm` for all its storage, `vmbr0` for networking
and no passthrough. Use an owner public key and enable the guest agent.
For the physical pilot use a disposable guest. The backup service may
still need commissioning.

With live capacity checks enabled, the trusted workflow verifies that
the name is new to main, absent from the enrollment ledger and has no
state or lock under its R2 prefix. The status explicitly says hardware
measurements are deferred. An existing offline host, missing state for
a known host or a replacement cannot take this path. When the lab is
disabled, only the ordinary offline checks run.

After the machine joins, Deploy checks the actual [resource limits](resource-policy.md)
before preparing the template and again before applying. Insufficient
capacity stops VM creation. If this happens before any VM was created,
remove the first guest declaration, let Deploy verify the empty node, then
resubmit a smaller request against live capacity. No reinstall is needed.
Before confirming enrollment, Deploy checks the VM's
identity and power and pings its enabled agent. For spare storage, custom
networks or hardware assignment, start empty and add the VM after discovery.

### Selecting the installation target

- Keep enrolled names in Git and add exactly one new name at a time. The next new
  machine confirmed at the console claims that name. The installer reports its NIC MACs;
  no service tag, motherboard UUID or disk serial is supplied by the user.
- The Worker recognizes any recorded NIC before considering pending names. An
  existing or retired machine cannot take a new name. Missing or duplicate firmware
  identifiers do not matter; a request matching two different NIC bindings is refused.
- On a new machine or replacement the installer suggests the smallest writable
  internal disk with no detected partitions, filesystem or label and zero
  readings at the first and last 1 MiB. **Data can remain in the middle.**
  Check the model, serial, size and generation before typing `erase`.
  Disconnect disks whose contents you cannot lose.
- To reuse an old drive after exporting its data, type `reuse` at the installer
  code prompt. Choose a listed device by its short name (for example `sda`).
  Enter the code, check the selected identity again and type `erase`.
  Enter alone cancels. This authorizes the Proxmox installer to repartition
  that one OS disk. It does not securely sanitize old blocks or erase
  additional drives. The menu excludes USB, removable, read-only and mounted
  devices, disks without a hardware identity, managed data, arrays, LVM,
  encrypted volumes and unrecognized filesystems. Selection is rechecked
  including disk sequence and write/discard counters. The menu is unavailable
  on a bound reinstall or interrupted-install retry.
- First boot records the system partition UUID. On a reinstall the installer
  requires that partition and the original Proxmox layout. A missing or duplicated
  target, extra partition, device change or write during confirmation stops the install.
  A legacy record without a partition or interrupted-install binding uses
  the fresh-install checks.
- If the first boot never registered, bump the generation. The retry must match
  the confirmed disk's hardware identity and capacity. It accepts an
  unpartitioned candidate or the expected installer layout. Missing or duplicate
  identifiers stop the retry. An interrupted reuse that still has the previous
  partition layout needs inspection. A retry cannot silently change targets.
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

Boot the USB before or after merging the declaration. Choose automated installation
and confirm [the trusted enrollment address](#usb-image).
When prompted, enter the current installer code. Check the host, generation and
disk before typing `erase`. Enter alone cancels. Confirmation expires after ten
minutes. Five consecutive bad codes across all clients lock enrollment. Reopen it and reboot the USB.
If the final response is lost, check the enrollment record before retrying.

After a valid code, the Worker checks GitHub's acceptance of an
`Enrollment dispatch check` run on main before offering the erase prompt.
It uses the actual Deploy workflow with `check_dispatch` set. Every job skips.
No machine name or install details go into this request. A missing token, denial,
timeout or unconfirmed response consumes the code and issues no grant. Restore
the repository's Actions write access, refresh `github/actions-token` in the
vault when necessary and run **Enrollment preflight** on main. It checks the
vault token, verifies that all jobs skipped and starts the disposable ISO test.
Run **Deploy** manually to republish a changed token, then use a fresh code.
If the host already joined, that manual deployment also picks it up. Keep
its generation and installed system intact.

The host installs, reboots from its
disk, registers its SSH host keys and CA, joins Tailscale with a single-use key, and
the Worker starts the deploy workflow. That workflow verifies the host, adds
`<name>.<domain>`, applies the declared configuration, and retires the install
credential. Then `ssh root@<name>` works over Tailscale SSH. Over the LAN, the recovery
key logs in as root.

### LAN recovery key

`homelab init` has 1Password generate `Homelab LAN recovery key` in the
recovery vault. Every host accepts it for root SSH on your home network, which
still works when Tailscale is down. There is no passphrase. 1Password protects
the key. The deployment service account can read this vault, and already has
root access to the hosts.

To use it, turn on the [1Password SSH agent](https://developer.1password.com/docs/ssh/agent/)
for that vault and run `ssh root@HOST_LAN_IP`. Without the agent, save the key
for one session and delete it afterwards:

```sh
umask 077
op read --out-file recovery.key 'op://DOMAIN-recovery/Homelab LAN recovery key/private key?ssh-format=openssh'
ssh -i recovery.key root@HOST_LAN_IP
rm recovery.key
```

### Emergency login

Before physical enrollment, `homelab init` prepares a separate recovery vault. The one
deployment service account needs read access to the lab vault and read/write
access only to that recovery vault. [Service account permissions are
immutable](https://developer.1password.com/docs/service-accounts/get-started/).
Replacing the existing account and updating the environment secret require
owner approval. Setup saves the vault ID in `RECOVERY_VAULT_ID`. Leave
`LAB_ENABLED` off until readiness and recovery have been checked.

`homelab preflight` runs **Enrollment preflight** on `main` with
**check_recovery** selected. The extra job uses the deployment
account to generate a password and save a dummy token in two test Logins.
It reads both back twice and checks that a retry returns the same values.
It refuses to use the lab vault. It reads no host inventory and assigns
neither credential to a machine. A manual dispatch without **check_recovery** skips those vault writes.

Keep `Proxmox preflight.invalid generation 1` and
`Homelab preflight.invalid reservation` for retries. A fresh dispatch
reuses those entries after a failure. Once both exist the check proves
readback and reuse only. Confirm that a **recovery** job on this account
reported `Proved creation and edit.` before relying on write access.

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
settings and state of its own node. Keep VM settings out of the enrollment
inventory. Follow the [image and first login guide](../images/README.md)
to configure owner SSH in cloud-init with the public key in your host file.
A workload receives no temporary CI login. Run any containers,
manage their data paths and publish their routes inside the workload.
The lab protects the whole VM through [the backup timer](../backups/vm/README.md).

For an existing deployment, use its current release to hand off managed
applications first. Verify a replacement backup and an independent login.
Retire the old app and backup settings in a separate deployment. The new
release rejects legacy `guests` and `initialize_backup` entries, old backup
requirements and Terraform outputs that still describe managed apps.
Remove even an empty `guests` object. Check the authenticated `/hosts` result
for each declared host and the prior Terraform outputs before upgrading.
If a legacy backup requirement remains, use the prior release to complete
the handoff and a verified deployment before retrying. Retired entries
stay in the ledger to protect previously enrolled network cards.

Preserve existing resource addresses or move them with a Terraform
`moved` block. Keep the same host backend. Require a plan with no VM
changes before editing size or hardware. See the [disposable address
move](../tests/proxmox/connected.sh) and [VM declarations](../tests/proxmox/guests.tf).
The fixture demonstrates the address change and supplies a temporary key
and CPU model. For the first move, match your existing VM resource exactly.
Use `git show 183eca61e3f1625b9903ed92940040ef785e40c1:terraform/main.tf`
to inspect the old Debian resource, including clone, disks, CPU, cloud-init
and startup settings. A different disk layout or owner key is a separate change.

For an ordinary VM, set `started = true` at creation and use
`lifecycle { ignore_changes = [started] }`. A manual stop then survives a
routine apply. Set `on_boot` according to the desired behavior on host reboot.
Check the plan for a restart when changing virtual or physical hardware.

### Attaching hardware

Read the target node's native `hardware/usb` or `hardware/pci` inventory,
network interfaces, cluster mappings and existing guest configurations first.
Include stopped VMs. Check the current driver and IOMMU group for PCI devices
on the node. Only root can list USB devices. `homelab host devices` prints the
command. Keep serial numbers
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

Pushes that only change host VM files can reuse the
running Worker and skip verified hosts unaffected since their last deployment.
After rotating credentials or changing external settings, use **Actions >
Deploy > Run workflow** on `main` with default inputs to republish the Worker
and reconcile all enrolled hosts.

## Additional storage

Bootstrap reattaches existing storage. Then `homelab-storage.service` reads
eligible unpartitioned internal drives end to end at low I/O priority in
the background. Only a drive without signatures, with zero bytes throughout
and unchanged device identity and write counters qualifies for unattended
pooling. A nonzero byte or read error preserves the drive. These scans can
take hours. Put the first VM on `local-lvm` to keep them off its boot path.
When a plan is short of space on `homelab` alone, Deploy waits at most three
minutes for an active scan and measures again. A shortage still blocks the
apply. Retry after the drive is ready. A failed service raises `spare-scan`
when monitoring is enabled. Use `journalctl -u homelab-storage` for details.

Verified blank drives extend the
host's `homelab` LVM group. Its `guests` thin pool uses 90% of the group. The
remaining extents provide space for metadata and repairs. The OS disk stays separate.

To use the pool, set `datastore_id = "homelab"` in the clone, disk and
cloud-init blocks. A lost member can cost the whole pool. Restore from an
independent backup before resuming service.

To add space to a VM, increase only the existing disk's `size` in Terraform.
Deploy checks the live disk options first. On an imported VM, Proxmox may
omit `aio` even when Terraform shows `io_uring`. Writing that default can
reboot the VM and leave a stale size in its configuration. If the check
asks for a stop, inspect `qm pending <id>` first. Plan the outage from the
live capacity recheck through deployment. A VM with `started = true` needs
`ignore_changes = [started]` to preserve a deliberate stop. Shut it down
gracefully, rerun the check and deploy while stopped. The first offline
resize writes the explicit I/O mode. Check `qm config <id>` before restarting.
Change disk options separately from growing disks.

After a resize, Deploy checks the active and next-boot disk configurations
and the size of the backing volume. If they disagree, stop and inspect
`qm config <id>`, `qm pending <id>`, `pvesm list <store> --vmid <id>` and
`qm disk rescan --vmid <id> --dryrun 1`. Review the proposed corrections
before changing metadata. Never shrink a volume to match a stale value.

Inside the VM, check the disk and filesystem sizes. Extend the partition
and filesystem if the OS has not done so. The [disposable test](../tests/proxmox/connected.sh)
grows a Debian ext4 root and checks the boot ID and workload data.

If a run stops with a missing or foreign volume group, check `pvs`, `vgs -o +vg_tags`
and `lvs -a -o +devices` before reconnecting any missing drives. A physical volume
left without a group after an interrupted addition is preserved for inspection.
The scan runs on the host even after the Actions job ends.

Existing ext4 drives labeled `homelab-data` remain separate. Bootstrap remounts them
by UUID after reinstall. Rebuild the USB before using this feature. Older images
can erase a smaller data disk. Reinstalling still erases everything on the
confirmed OS disk, including any guests on its local storage.

## Host security updates

Nothing installs Proxmox updates for you. A new machine usually has some pending,
so `homelab health` reports `security updates pending` until you install them.
It prints the command, for example

```sh
ssh root@first.example.com 'apt-get update && apt-get dist-upgrade'
homelab host reboot first
```

The reboot loads a new kernel and needs the `power` feature. Without it, reboot
from the Proxmox page or over SSH. VMs that start on boot come back by themselves.

## Watching progress

Follow **Publish enrollment and deploy** in Actions. The summary shows UTC stages
through DNS, Proxmox, Terraform, platform checks, backup, restore and
cleanup. Use the first failed stage and exit code even if recovery also failed.
Run [`homelab logs --run <run-id>`](diagnostics.md) for the failed steps.
Add `--lab` for private Worker events and `--r2` for files from this attempt.

The authenticated Worker `/hosts` response shows the last contact, current phase
(register, download, install, network, connect or confirm) and last failure with its count.
The installer error tail stays private. On the host, see `journalctl -u homelab-enroll`
and `/var/lib/homelab-enroll/phase.err` during a failure. Each phase
replaces this file. A successful enrollment removes it. Without a network
the host cannot report.

Live trials save the first observed error per phase and exit code in private R2
under `homelab-recovery/diagnostics/<run-id>-<attempt>/`. On failure the runner
also tries to save the latest enrollment status, node inventory and enrollment
journals there. These files survive trial cleanup. Delete them after diagnosis.
A hard stop can prevent final collection. If the entire workflow stops,
run `bash tests/live/cleanup.sh RUN_ID-ATTEMPT` with the same Cloudflare
credentials, account ID, zone ID and DOMAIN. Check Drive and R2 separately.

Run `homelab enrollment status` on either computer to check enrollment
progress. For the optional browser view open `https://enroll.<domain>/status`
as `lab`. With the owner's approval derive the read-only password in a
private terminal on either OS. Replace `LAB_VAULT` with the dedicated
vault name. Keep the result private. Never paste the deploy token into a browser.

```sh
op read "op://LAB_VAULT/deploy-token/password" | node -e "const t=require('fs').readFileSync(0,'utf8').trim(); if(t) console.log(require('crypto').createHash('sha256').update(t+':status').digest('hex'))"
```

The page refreshes every 15 seconds. “Answered” means waiting for first boot.
Compare the requested commit with the last verified commit and follow the
Actions link for detailed logs. A hard stop can leave the last stage on screen.
Verification describes the last deployment check, not continuous health.

The nightly VM backup job reports directly to the Worker. A failure keeps
the last successful time visible. After 30 hours without a success, the page
shows the backup as overdue and flags any prior failure. Check
`journalctl -u homelab-vm-backup` on the Proxmox host to distinguish a
backup failure from a lost report. The token covers one host and generation.

## Recovery

- **Deploy from a laptop:** disable the Deploy workflow, wait for any running job to
  finish, export the [deploy job's provider settings](../.github/workflows/deploy.yml)
  and `ENROLL_URL`, join the tailnet, run `deploy/hosts.sh`, then re-enable the workflow.
- **Enrollment records:** each deployment saves an export to R2 (`enroll/`). Durable
  Objects also keep 30 days of point-in-time recovery. To restore, POST the export to
  `/import`, compare its generations with `hosts.json`, then run `homelab enrollment open`.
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
- **Whole VM recovery** requires a verified encrypted point and its matching
  key. Follow [the PBS recovery steps](../platform/README.md#encrypted-vm-backups).
  [Keep the original VM offline](../backups/vm/README.md#recover-a-workload)
  and verify data, identity and the Terraform plan before restoring traffic.
