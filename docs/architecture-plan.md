# Homelab architecture plan

Status: implementation authorized, updated 2026-12-10. This is the working document for
skaria.cloud. It separates **decisions** the user has made from **proposals** that
are still under discussion. The existing repository is a prototype, not a constraint.
Earlier candidates and reviews are summarized in [the history](architecture-history.md);
they are not decisions.

On 2026-12-08 the user asked Opus to implement this plan, keep it lean, and expect
evaluation on additional lines. Proceed through the build sequence with small,
tested commits. Technical proposals must still pass their stated tests; missing
account access and physical hardware are concrete dependencies, not presumed proof.

Rules for this file:

- Promote only explicit user agreements to the decision record, with date,
  rationale, consequences, and what would cause a revisit.
- Describe who performs each operation, what authorizes it, where inputs come
  from, and how it recovers from failure.
- Store secret references and policies here, never credentials or recovery keys.
- Turn agreed designs into implementation tasks only after agreement.

## Requirements and context

Confirmed by the user:

- Keep the repository small, lightweight, understandable, and IaC-based. Prefer
  existing tools, a few reusable entrypoints, and tests tied to real failure modes.
  No custom orchestration or testing framework, duplicate checks, broad matrices,
  arbitrary boot deadlines, redundant preflight gates, or extra approval steps.
- The repository is public and should explain the lab to other people.
- GitHub-hosted runners perform deployments initially. Keep the commands portable
  so another runner can replace GitHub later.
- Changes are declared in PRs (an agent may prepare them). Merging to main brings
  infrastructure and services to the declared state without routine manual
  commands, and the result reports which targets succeeded or remain incomplete.
- Per-machine disk details (serials, udev properties) are not known in advance, and
  the user cannot inspect the device to find them (2026-12-08). OS-disk selection
  uses the smallest disk by total capacity (2026-12-10); no serial input is required.
- Custom-built PCs may have no useful system serial or service tag (2026-12-10).
  Enrollment must discover identifiers automatically; the user need not supply them.
- Onboarding a machine means declaring it in Git and booting a reusable USB.
  Normal setup then finishes without console, dashboard, or laptop commands. A
  small enrollment service on Cloudflare Workers is acceptable. Replacing the USB
  should be easy; normally one USB is active.
- Automate storage setup, host access, credentials, provider configuration, and
  application connections. The user can SSH in after onboarding.
- Human access uses Tailscale SSH and memorable, user-selected machine names.
- Tailscale provides sensitive private access; Cloudflare Tunnel provides services
  that should open in a browser on another PC. Both use the Cloudflare-managed
  domain skaria.cloud.
- Normal operation must not require repeated interactive 1Password logins.
- Show onboarding progress after USB boot without needing the machine's console:
  last confirmed stage, last contact, deployment run and verified result.
- Use a dedicated `skaria.cloud` 1Password vault as the credential source, with one
  service-account credential stored in GitHub. Real-account development tests must
  exercise the same credential flow as deployment; make this setup easy to copy.
- Test the automation before installing real machines. Simulated hardware and
  external services are acceptable; replacing Proxmox itself with mocks is not.
  No spare local machine or standing server rental. A dedicated staging cluster
  may exceed the compute budget.
- Support VMs and containers, databases, persistent application files, and
  deliberate movement of services (with data) between machines.
- Brief planned downtime is acceptable. Reliable backups and simple recovery matter
  more initially than automatic failover.
- The Radxa must not be essential: no deployment, state, enrollment, routing, or
  backup scheduling may depend solely on it.
- The first workload is `factory.skaria.cloud` (T3 Code with Claude Code CLI, Codex
  CLI, Grok Build, Antigravity, isolated Pi instances, and access to local model
  endpoints). Its complex software lives in a separate `factory` repository; its
  releases flow into Home Lab and deploy automatically. Simpler services stay here.
- Google Drive (personal account) has about 4.5 TB free for off-site backups.
- The existing configuration has never managed the actual lab; earlier work-log
  tests do not establish production readiness.

### Hardware

| Device | Known information | Role |
| --- | --- | --- |
| ~3 Dell OptiPlex Micro 7080s | RAM, CPUs, disks, and networking not recorded | Compute candidates; allocation undecided |
| Previous desktop PC | Specifications and availability not recorded | Undecided |
| Radxa Q6A | ARM; board-specific image/firmware path unverified | Optional only; never essential |
| Future NAS (~6 months) | Repurposed OptiPlex or separate NAS; NVMe considered | Undecided |

Unknown: which devices stay on, whether all share one wired LAN, usable disk
capacity, existing data to preserve, and router/DHCP control.

## Decision record

**R01. Public repository (2026-12-06).** Configuration and automation source are
public; credentials, private state, and backups stay private. GitHub reports the
repository as public.

**R02. GitHub-hosted runners for deployment (2026-12-06).** Standard runners are
free for public repositories, removing the minute-budget objection and the need
for an always-on local controller. This does not adopt every detail of historical
Candidate A. Revisit if cost, access, or reliability justify it.

**R03. Reusable USB, unattended host setup (2026-12-06).** One USB serves future
installs. After the device declaration, physical onboarding ends with booting the
USB and selecting installation. Per-host USB preparation and post-install laptop
bootstrap commands do not meet this goal. Initial account setup and occasional USB
refresh are separate concerns.

**R04. Cloudflare Workers for enrollment (2026-12-06).** The service runs outside
the lab and works when no lab machine is running. Record store, credential
protocol, endpoint, and plan/cost remain open.

**R05. Tailscale SSH and named machines (2026-12-06).** The user accepted the
naming proposal: `account@machine.skaria.cloud`, with short names where client
configuration allows, backed by Cloudflare DNS-only records pointing at Tailscale
addresses. Account name, client distribution, and factory guest mapping remain open.

**R06. Test with real Proxmox before live installation (2026-12-06).** Preserve
real Proxmox, Ansible, and bpg provider integration; fake external services and
hardware where useful. Standard GitHub Linux runners are the test location. The
existing container and Proxbase are both fixture options; neither has formally
been selected, though Proxbase now runs the connected trial (see Testing).

**R07. Factory is the first workload (2026-12-06).** Physical assignment and guest
placement remain open in Home Lab. Factory defines its application and model-endpoint
requirements. Test the combined software path before physical onboarding.

**R08. Lean implementation and validation (2026-12-06).** Home Lab keeps a small
infrastructure fixture and a factory release smoke test. Factory owns detailed
agent tests. Extra providers and hardware variants must not multiply every PR's cost.

**R09. Factory in a separate repository (2026-12-06).** Working direction: Home Lab
selects an immutable factory release through an update PR, auto-merged when
eligible. Artifact format, bot, and exact contract remain open. No factory
repository, workflow, or deployment exists yet.

**R10. Enroll one new machine at a time (2026-12-10).** Git reserves the chosen
name for the next new machine booted with the authorized USB. Enrollment discovers
and records its identifiers automatically. The user accepts USB possession as the
initial authorization and will keep it in a safe. Use `enroll-test` in test examples;
`factory` is reserved for the real machine.

**R11. Smallest disk is the installation target (2026-12-10).** Choose by total
device capacity, not partition size or free space. Eligible targets are writable
internal disks only, excluding the installer medium and USB/removable storage.
If several eligible disks share the smallest capacity, choose one and continue;
the user explicitly accepts any tied disk. Use a deterministic ordering for that
choice, without another approval step. The user accepted this installer policy
and authorized the next real-image test.
The policy applies to each explicitly authorized installation, including reinstalls;
it does not move a running installation when another disk is attached. Consequently,
adding a smaller eligible disk makes it the target of the next authorized reinstall.

**R12. Central credential source and real-account tests (2026-12-10).** The user
wants a dedicated `skaria.cloud` 1Password vault, one GitHub bootstrap credential,
and development tests using real credentials. This replaces the plan to defer
1Password until factory and store each provider credential separately in GitHub.
The trusted acceptance test must use real providers. The proposed split below
retains credential-free unit and public PR checks.

**R13. Visible progress after USB boot (2026-12-10).** The user needs to see the
machine's progress through installation, enrollment and deployment. A small private
view backed by the existing Worker is proposed below; no progress UI exists yet.

## Build status

As of 2026-12-10 on PR #1, all three checks pass on `664bada`: ten Worker tests,
real ISO discovery and [connected Proxmox](https://github.com/Skarian/homelab/actions/runs/48691494685).
"Fixture" means GitHub-hosted runners with real Proxmox and installer media; no real
account, lab network, or OptiPlex has been used.

| Step | Implemented | Proven | Outstanding |
| --- | --- | --- | --- |
| 1. PR CI | `integration.yml` and `enrollment.yml` on relevant PR paths, no secrets | [connected run](https://github.com/Skarian/homelab/actions/runs/48206142330) on a PR | — |
| 2. Credentials and identity | Per-run expiring tokens; host config separate; verified SSH and TLS | Same run: impostor host key, untrusted CA, and wrong name rejected; no token left after each phase; second deploy unchanged | — |
| 3. Installer handoff | Automatic discovery Worker, smallest-disk USB helper, first-boot service, QEMU/UEFI test | [Enrollment run](https://github.com/Skarian/homelab/actions/runs/48691494754) on `664bada`: ten Worker tests; real 9.2-1 ISO claims a name without supplied machine identifiers; second VM refused with markers intact; one tied 16 GiB disk selected and all other markers preserved; Secure Boot, SSH verification, fake-key handoff, USB-token exclusion and reboot pass | Physical firmware and disks; live Tailscale join |
| 4. External services | `deploy.yml`, `deploy-lab.sh`, HCP `cloud` block, DNS, R2 exports, per-host report | Nothing live | One-vault credential loading, real-account acceptance test, visible progress; accounts in [operations](operations.md#one-time-setup-not-yet-done); Tailscale SSH root/SFTP, state locking, fresh-runner state reuse |
| 5. Factory and data | Sample-app backup/restore through restic and rclone | Local SFTP backend: backup, guest destroyed, fresh guest restored ([run](https://github.com/Skarian/homelab/actions/runs/48211863282)) | Factory repo and release; Google Drive OAuth; 1Password app secrets |
| 6. Physical OptiPlex | Smallest-disk flow and automatic discovery tested virtually | Virtual only | Network, recovery key; physical USB boot, disks, NICs, walk-away with USB inserted |
| 7. Stateful move | Not implemented | — | See below |

Proxbase findings that still apply: Proxmox 9 replaced `VM.Monitor` with
`VM.GuestAgent.Audit`; Debian 12's `cloud-init clean --machine-id` breaks boot, so the
template empties `/etc/machine-id`; the node needs a 64G root disk. The template
now also drops SSH host keys so each clone's key exists only after it generates one.

Step 7 limits: a second Proxbase node fits the runner's memory, but a Proxmox
cluster shares VM IDs while the template (VM 9001) and guest disks use node-local
storage, so the template must become per-node or shared storage must be chosen first.
That is the pending cluster/storage decision. Until then, backup and restore into a
guest on another node is the move path; it is proven only on one node. NAS, ARM, and
GPU work were left alone.

The [Compose container fixture](../proxmox/dev/compose.yml) remains a local macOS aid.

## Proposals under discussion

These are not decisions.

### Merge-driven deployment

Implemented as [`deploy.yml`](../.github/workflows/deploy.yml) and
[`scripts/deploy-lab.sh`](../scripts/deploy-lab.sh), not yet run against real
services. The plan check refuses unlisted deletions (`ALLOW_DELETE` names them), and the
job summary reports each host's enrollment state and whether the commit was verified;
the Worker keeps each host's last verified commit.

1. An agent edits declared configuration and opens a PR. PR checks run without lab
   credentials or access to the private lab network; describe expected downtime
   and data movement in the PR.
2. Merging authorizes routine deployment: no second approval or personal 1Password login.
3. One trusted job pins the main commit, obtains scoped credentials, joins Tailscale
   via GitHub identity federation, and checks the live plan before applying.
   Unexpected data deletion, VM replacement, or duplicate stateful resources stop it;
   intended destruction must be explicit in the reviewed configuration.
4. It applies in dependency order, checks configuration and service health (data
   mounts, database access, routes, not just "container running"), and reports per-target
   results. The desired commit is recorded separately from the last verified commit.

Only one deployment changes the lab at a time, covering Ansible phases as well as a
Terraform state lock. GitHub concurrency serializes the complete CI job without
cancelling an active apply. For laptop recovery, pause deployment triggers and wait
for any active job to finish; the state lock alone does not serialize Ansible.
Retry safe operations; check real progress before retrying an
interrupted migration. A Git revert does not reverse database changes. Scheduled runs
can detect drift but are not continuous monitoring. Running applications must not
depend on a runner.

### Credentials (fixture proven; vault integration planned)

Each deployment creates its own Proxmox API token with a six-hour expiry (the
GitHub-hosted job limit) and removes it on exit
([`scripts/pve-token.sh`](../scripts/pve-token.sh)). Host configuration no longer
creates tokens, and the 1Password token-writing roles are gone. The runner reaches
hosts as root over SSH (Tailscale SSH in the lab), so it has host administration
authority anyway; a restricted API token does not reduce that. Guests get an expiring
per-run SSH key through the guest agent instead of a long-lived key. Keep app secrets
and recovery credentials in 1Password. Live Tailscale SSH root access and Ansible
file transfer remain unproven until the accounts exist.

| Holder | Proposed access |
| --- | --- |
| Agent preparing a PR | Configuration and secret references only |
| PR checks | No lab credentials or private network access |
| Trusted main deployment and acceptance test | One read-only 1Password service-account token in a main-only GitHub environment; provider secrets loaded from the dedicated vault; Tailscale access through GitHub identity federation |
| Temporary runner | Only the loaded credentials needed for its job, Tailscale SSH access and a per-run Proxmox API token |
| Enrollment Worker | USB-token verifier, tag-limited Tailscale key issuer, repo-scoped workflow-dispatch credential; no 1Password access |
| Managed host or app | Its own runtime secrets in protected files; no vault-wide token |
| Recovery operator | Documented way to obtain credentials and run the same commands outside GitHub |

GitHub stores `OP_SERVICE_ACCOUNT_TOKEN`; the account can read only the dedicated
vault. Git contains configurable `op://<vault>/<item>/<field>` references. Use the
official secret-loading action, with its token scoped to that step. Local trusted
integration runs resolve the same references with the 1Password CLI. Service-account
access removes routine interactive prompts; initial account setup remains one-time work.

The runner deploys the Worker's required secrets from the vault: Tailscale issuer,
workflow-dispatch credential and deploy token; derive the USB-token hash from the
vault's USB credential. Hosts and the Worker never receive the vault-wide token.
Per-run Proxmox tokens remain generated, not written back to the vault. Keep the
private recovery SSH key outside the automation-readable vault; its public key can
be shared. Provider credentials still live in Worker secret storage where needed,
but deployment synchronizes them from one source. Masking does not make arbitrary
logs, first-boot URLs or installer-image artifacts safe to publish.

**Trusted acceptance test (planned):** use real Cloudflare, Tailscale, HCP and Drive
credentials from this vault, the real ISO and the deployment entrypoint. Give it a
separate enrollment Worker/store and USB token, host/DNS names, Terraform workspace
and backup prefix. It must never claim the real lab's pending name or share its
state. These are disposable resources in the same accounts, not a standing staging
cluster. The shared service account still carries lab authority; namespacing is not
a separate security boundary. Clean up only that run's recorded resources.

Run this from trusted main code, automatically for relevant changes and on explicit
dispatch. Keep unit tests, rejection tests and public PR checks credential-free;
never execute an untrusted PR head in the secret-bearing job. Their existing fake
keys remain useful, but passing them does not replace the real-account acceptance
test. Copies of the repo populate the documented vault items, set one GitHub secret
and their non-secret account/domain settings, then run the same setup.

SSH host keys and the Proxmox CA come from first-boot registration, authenticated by
the install generation's nonce. Deployments use them with strict host-key checking and
`https://<name>.skaria.cloud:8006/`, which matches the installer-issued certificate.
Terraform trusts the CA through `SSL_CERT_FILE` (bpg has no CA option) and still
checks the name. The fixture proves both rejections. That Tailscale SSH presents the
registered `/etc/ssh` keys is expected from tailscaled but not yet observed. Terraform
uses only the API.

### Progress after USB boot (planned)

Reuse the enrollment records for a small read-only page at
`enroll.skaria.cloud/status`, with a proposed Cloudflare Access login. Keep the
installer endpoints on their existing machine credentials, so a browser login never
blocks an install. Protect the status data route as well as the page, including
alternate Worker URLs. No frontend framework or separate monitoring database.

Show confirmed stages: **waiting for USB → installer contacted / waiting for first
boot → first boot reached → Tailscale joined → deployment queued/running → host and
guest configured → service checks passed**. Each update includes its time; show
retry/failure information, a GitHub run link, desired commit and last verified commit.
If no further report arrives, show when contact stopped and that progress is unknown.
Answer delivery does not prove installation completed, and first-boot-script download
does not prove it ran. The installer has no continuous telemetry in our current path;
do not invent a percentage or add an arbitrary deadline.

The first-boot service reports through its generation credential; CI reports with
the deploy credential, bound to the generation, commit and run. Old runs must not
overwrite newer progress. Keep stages and safe error summaries separate from secrets
and raw command output. Mark ready only after the intended services pass checks;
this is a deployment result, not a claim of continuous service monitoring.

Prove the view in the real-account trial: observe a paused stage, an actual retry or
failure, a successful completion, and rejection of unauthenticated status access.

### Reusable USB enrollment (automatic discovery proven in QEMU)

**Current proof boundary:** the [real ISO run on `664bada`](https://github.com/Skarian/homelab/actions/runs/48691494754/job/149667756442)
booted a VM with no supplied DMI serial or UUID against only
`{"enroll-test":{"generation":1}}`. Its reported NIC MAC bound that name; a second
VM was refused after the claim and retained its disk markers. Live accounts and
physical hardware remain untested.

**Accepted and implemented approach (R10):** Git reserves one name, such as
`enroll-test`, for the next new machine booted with the authorized USB. The USB
credential authorizes initial admission; registered keys authenticate later access.
No hardware identifier or disk serial is required from the user.

The Worker recognizes machines
by the NIC MAC addresses already reported by the installer. Keep firmware UUIDs
and serials as descriptive data, not prerequisites. A valid USB request follows:

- MACs match one stored machine: only a higher Git generation authorizes reinstall.
  Otherwise refuse; an existing machine never takes another pending name.
- No match: exactly one unbound Git name can be claimed. Store its MACs, generation,
  and nonce atomically before returning the answer. No pending name or several
  pending names means no installation. Requests without usable MACs cannot bind.
- MACs match several records: refuse the conflicting identity. Duplicate firmware
  UUIDs or placeholder serials do not cause this conflict.
- A lost answer consumes the claim; bump the bound machine's generation to retry.
  Complete motherboard/NIC replacement needs an explicit binding reset. A moved USB
  Ethernet adapter carries its identity with it. Inventory keys are stable identities:
  changing a key declares a new reservation; the old bound machine remains recognized
  and is refused. Automatic renaming is not implemented.

Records, deployment lookups, verification routes and recovery exports now use the
declared name rather than a supplied serial. The existing refusal to enroll from a
missing or unreconciled restored ledger remains. No live enrollment service has been
configured; old serial-keyed trial exports are not automatically migrated.

**Installer trial (passed on `5bf6f4e`):** The pinned 9.2-1 ISO contains
`proxmox-fetch-answer` in `/pve-installer.squashfs`; its shell tools are in the base
filesystem. `build-iso.sh` now installs `src/select-disk.sh` around the native fetcher:
fetch the authorized answer, select the smallest eligible local disk using kernel
capacity data, and replace an exact `__OS_DISK__` placeholder before the standard
installer parses it. Ties are ordered by kernel device name. No eligible disk means no
writes; an older image cannot match the placeholder and must also fail before writes.
This replaces the Worker's NVMe default and per-host disk filters. The build preserves
trusted overlay metadata using a Linux scratch volume and Docker build capability,
and retains the ISO UUID. [The real-image run](https://github.com/Skarian/homelab/actions/runs/48687114405/job/149652665029)
passed UEFI/Secure Boot, disk selection, preservation markers and reboot checks.
Disk-policy changes require refreshing the reusable USB. Automatic discovery is a
Worker change; it uses the installer payload already sent by that same USB.

The actual installer payload now proves discovery without a predeclared identifier.
Smallest-disk selection (R11) runs locally before writes; the answer request contains
no disk list. The fixture has
a 32 GiB first-enumerated NVMe disk, tied 16 GiB NVMe/SATA disks, and a 4 GiB writable
USB disk, with markers on each. The run selected the 16 GiB NVMe disk and preserved
the other three markers. Both VMs used distinct emulated NIC MACs, absent from the
Git inventory; the second VM was refused and retained all its markers. An initial empty registration request got a
500 response; the first-boot service retried successfully about 30 seconds later.
Ten Worker tests pass locally and on GitHub, including concurrent claims, recognition while
another name is pending, generation changes and retired credentials, missing/invalid
MACs, duplicate firmware identifiers and conflicting NIC bindings. The ISO trial
asserts the exact reported MAC in the stored binding before starting the second VM.

[`enroll/`](../enroll/) is a Worker at `enroll.skaria.cloud` with one SQLite-backed
Durable Object. Git ([`hosts.json`](../hosts.json), deployed with the Worker from main)
declares hosts; the store records consumed generations, host keys, CA, disks, and the
Tailscale device. Requires wired network and outbound internet.

1. Git declares the name, install generation and optionally network settings. An
   unrecognized machine claims the sole pending name using its automatically reported
   NIC addresses. The answer uses the exact `__OS_DISK__` placeholder;
   the USB helper replaces it with the locally selected smallest internal disk.
2. The USB sends its revocable token as `Authorization: Bearer` (pve-installer 9.2
   `--answer-auth-token`). The Worker claims the generation synchronously before
   answering. A retry from that machine gets 409; a second new machine gets 403
   because the reservation is consumed. The answer carries the generation nonce in
   the first-boot URL. Treat that URL and request logs as private until it is retired.
3. The first-boot hook installs a persistent systemd service. It registers host keys,
   CA, and disks with the nonce and receives one single-use, pre-authorized
   `tag:homelab` key; retries reuse it. The host joins Tailscale directly and reports
   its node ID. The Worker checks the device's hostname and tag through the Tailscale
   API, refuses a different device for the same record, and dispatches `deploy.yml` on
   main. The native installer webhook is not used: first-boot registration alone
   covers a lost callback, and an expired key needs a new generation.
4. The deploy workflow joins Tailscale through GitHub federation, uses the recorded
   address and keys, points `<name>.skaria.cloud` at the host, deploys, then records
   the verified commit and retires the nonce.

A lost answer or failed install needs a new generation in Git; a missing callback
never re-authorizes a wipe. The USB token proves possession, not hardware identity:
under R10, the token alone can claim the pending name, join the tailnet, and receive
that machine's deployment. This is the accepted USB-possession trust model. Enrolled hosts get no
outbound tailnet grants, deployment uses the device the Worker verified, and a lost
USB is revoked by changing its hash. The Worker dispatches only `deploy.yml` on `main`,
although its GitHub token is repo-scoped. Cloudflare uses normal HTTPS validation.
A new or restored store refuses installs until a person opens it, so missing or stale
records never make declared hosts eligible again.

`enroll/build-iso.sh` builds the image with the pinned 9.2-1 ISO and the Proxmox
assistant in a Debian container. The answer contains the recovery SSH public key for
LAN access. Tests use disposable tokens; the real image stays on the user's computer.

### State and one-time setup

Recommend HCP Terraform in **Local execution mode**: GitHub executes Terraform;
HCP stores state, locks, and history. Its current free tier covers 500 managed
resources. Test locking with the pinned CLI and keep an independent private export.
This adds an account but avoids building a state server. See [execution settings](https://developer.hashicorp.com/terraform/cloud-docs/workspaces/settings#execution-mode)
and [current free-tier terms](https://www.hashicorp.com/en/blog/continuing-hcp-terraform-s-enhanced-free-tier-experience).

Enrollment records are durable too: they contain consumed generations, device IDs,
and SSH pins. Use the store's recovery facilities and a private export. Missing or
restored-old records must not silently make every Git host eligible for installation.
Stop enrollment until records are reconciled; existing workloads keep running.

One-time setup connects Cloudflare, Tailscale, GitHub, and the state backend, creates
the scoped credentials, and prepares the USB. Account ownership and initial access
cannot bootstrap themselves from an empty repo. Automate the configuration after
those initial authorizations. Populate the dedicated vault for the live integration
milestone; factory later adds its own secret items. This setup is not repeated for
each new machine.

Before the physical pilot, settle LAN address assignment without per-machine MAC
entry or router visits. The installer can turn its DHCP-derived address into static
configuration; leaving it unreserved risks address conflicts. Proposed paths are
automated router reservations, if supported, or a static range outside the DHCP pool
configured once, with NIC selection discovered locally. The current Worker's static
network path requires a supplied MAC and must change. This does not block the virtual
installer spike; the real router/subnet configuration is still unknown.

### Machine names

A stable inventory key sets the hostname, Tailscale name, and DNS record. Automatic
renaming is not implemented; a renamed Git key is a new declaration and cannot be
claimed by the old bound machine. `ssh neil@worker1.skaria.cloud`
(account illustrative); MagicDNS allows `ssh neil@worker1`, and generated client config
can allow `ssh worker1`. DNS records are updated from authenticated enrollment results.
Name collisions are rejected, and host verification is never disabled.

### Factory release contract

| Home Lab owns | Factory owns |
| --- | --- |
| Hosts, guests, placement, resource limits | T3 Code, agent software, versions, in-guest setup |
| Disks, mounts, backup execution and restore wiring | Which data persists; consistent backup preparation |
| DNS, Tailscale, tunnels, network policy | Endpoints, health checks, sandbox behavior |
| Delivery of scoped runtime secrets and model endpoints | Provider login lifecycle |
| The exact release deployed | Release artifacts, tests, upgrade compatibility |

Contract: pinned release (immutable digests), target guests, resource requirements,
persistent paths, secret references, and a health check, using ordinary Compose or
Ansible interfaces. Home Lab provisions any factory VMs; two repositories never manage
the same VM. Flow: factory merges and publishes; a bot (Renovate is an option) opens a
Home Lab PR; integration checks pass; eligible version-only updates auto-merge and deploy.
Storage, privilege, or data-format changes need an explicit upgrade plan. Factory CI
and the bot get no Home Lab vault or Proxmox credentials.

## Choices to settle as work reaches them

Use the proposed per-run Proxmox tokens, host/disk selection with one destructive
authorization per generation, and HCP state as implementation defaults. The
installer and SSH tests must establish feasibility before live use. Record any
necessary departure and its evidence instead of silently changing the design.

Before the physical pilot, record actual hardware, addresses, recovery access,
factory placement, and the human SSH account. Before valuable data is kept, choose
acceptable data loss and recovery time, Google authentication, backup keys, and
restore procedure. Downtime tolerance does not define data-loss tolerance.

Before multi-node operation, settle cluster membership, quorum, uniform storage,
and explicit movement of stateful workloads. NAS, ARM images, GPU passthrough,
VLANs, tunnel failover, and advanced scheduling can wait. Each later design must
explain its trigger, credentials, completion check, and recovery; no framework is
needed to document these.

## Factory release contract: Home Lab side

No factory repository, release artifact, or bot exists (checked 2026-12-08), so no
factory integration was built or tested. The sample app shows the Home Lab half of
the contract with ordinary Ansible: a version pinned in Git (`app_version`), a
Terraform-provisioned guest, a persistent path (`/var/lib/homelab-probe`), an
application-consistent backup, restore into an empty guest, and a health check
(the HTTP record check). A factory release would add an immutable artifact digest,
resource requirements, and secret references; Renovate or a factory workflow would
open the version PR. Factory extends the vault integration established by the live test.

## Proposed build sequence

The next milestone is **a blank virtual machine installs itself and becomes
manageable without manual commands**. Factory follows that proof. Keep changes in
small PRs with the completion evidence below; these are milestones, not one giant PR.

1. **Make the connected trial normal CI.** Preserve the passing bootstrap,
   Terraform, and application test; run it for relevant PRs. Keep checks on public
   PRs separate from deployment credentials. Use the existing scripts rather than
   introduce a test framework. Done when a PR exercises the current connected path
   and a documentation-only change does not boot Proxmox unnecessarily.

2. **Simplify credentials and verify connections.** Make the bootstrap's host
   configuration repeatable separately from per-run API token creation and cleanup.
   Enable real SSH host verification and Terraform TLS verification in the fixture.
   Done when the connected test passes with those checks enabled, a wrong identity
   is rejected, and this run's token is gone after cleanup. Expiry handles a lost
   runner; no custom boot deadline is needed.

3. **Prove our installer handoff.** Prepare the exact pinned Proxmox ISO with a
   test-only USB credential. Boot it against a local enrollment service in QEMU;
   test the actual answer retrieval, disk selection, and installed first-boot code.
   Proxbase v0.4.2 supplies its own answers and hook, so its current test does not
   establish this. Use a small QEMU/UEFI boot test alongside the existing fixture. Done
   when an unidentified VM takes the sole pending `enroll-test` name, installs onto
   one smallest eligible disk without prompting on ties, and preserves every other
   disk's marker. A second VM is refused with disks untouched. First boot receives
   its private credential, and reboot with the image attached boots the installed
   disk. **Passed on `664bada`** with the actual installer wrapper. Fast Worker tests
   cover reservation claims, recognition, authorized
   reinstalls, lost callbacks, and missing state. No generic provisioning framework.

4. **Connect the real external services on a disposable machine.** First implement
   the one-vault credential flow and progress view above. Set up the Worker,
   Tailscale policy, DNS access, and independent state. Exercise the actual image
   from trusted main code using real vault credentials and disposable resources,
   without an existing lab node. Prove Tailscale SSH root access and Ansible file transfer.
   Then connect merge/enrollment triggers to the same deployment entrypoint. Done
   when named SSH and the sample app work, an update preserves data, a fresh runner
   reuses remote state, competing Terraform writers are locked out, and cleanup
   removes the test resources. Show the stages, last contact, failures and verified
   commit per target without requiring the machine's console.

5. **Test factory and data recovery in a guest.** Home Lab provisions its VM; the
   separate factory repo supplies a pinned release and detailed agent tests. Add
   unattended 1Password access for its secrets, persistent disks, and application-aware
   backup to Google Drive. Done when a factory update reaches a disposable guest
   through a Home Lab PR, its service check passes, and a backup restores into a
   fresh guest. Test local-model connectivity with a stand-in; real GPU behavior
   needs its own hardware check. Keep state and enrollment exports recoverable too.

6. **Onboard one physical OptiPlex.** Enrollment records disk and network identity.
   Use the same tested image preparation and onboarding path. Verify firmware boot
   behavior, the selected disk, networking, virtualization, and LAN recovery SSH.
   Done when booting the USB results in a configured host and the tested factory
   guest, and leaving the USB inserted does not trap it in the installer. This is
   where the hardware-specific walk-away promise can be established.

7. **Expand after testing a move.** Add a second virtual node and prove that a
   stateful service moves with its data and can be recovered after interruption.
   Settle cluster and storage choices before multi-node production. Add remaining
   machines incrementally; NAS, ARM, and GPU work are separate additions.

The local tests prove our code and failure handling; the trusted integration proves
provider authentication and connectivity; the physical pilot proves hardware.
No one layer substitutes for the others. New checks should protect a specific part
of this sequence, with service-readiness checks instead of arbitrary boot deadlines.

## Sources

[GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions),
[scheduled workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule),
[GitHub environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments),
[1Password service accounts](https://www.1password.dev/service-accounts),
[1Password GitHub Actions](https://www.1password.dev/ci-cd/github-actions),
[GitHub trusted workflow guidance](https://docs.github.com/en/actions/reference/security/secure-use),
[Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/),
[Tailscale GitHub Action](https://tailscale.com/docs/integrations/github/github-action),
[Tailscale auth keys](https://tailscale.com/docs/features/access-control/auth-keys),
[Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh),
[MagicDNS](https://tailscale.com/docs/features/magicdns),
[public DNS for Tailscale addresses](https://tailscale.com/docs/reference/dns-in-tailscale#public-dns-records),
[Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/),
[Cloudflare storage options](https://developers.cloudflare.com/workers/platform/storage-options/),
[Cloudflare local Worker testing](https://developers.cloudflare.com/workers/testing/vitest-integration/),
[Durable Object storage and recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/),
[Proxmox automated installation](https://pve.proxmox.com/wiki/Automated_Installation),
[Proxmox token expiry](https://github.com/proxmox/pve-docs/blob/master/generated/pveum.1-synopsis.adoc),
[Proxmox installer auth option](https://github.com/proxmox/pve-installer/blob/master/proxmox-auto-install-assistant/src/main.rs),
[ISO-specific auth support](https://forum.proxmox.com/threads/proxmox-backup-server-4-2-1-automated-install-auth-token-issue.186914/),
[Proxbase](https://github.com/virtbase/proxbase),
[container image source](https://github.com/LongQT-sea/containerized-proxmox),
[Terraform provider mocks](https://developer.hashicorp.com/terraform/language/tests/mocking),
[Renovate image updates](https://docs.renovatebot.com/docker/).
