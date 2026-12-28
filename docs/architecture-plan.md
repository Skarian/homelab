# Homelab architecture plan

This document records the design as of 2026-12-22. Use the
[first-host walkthrough](first-host.md) and [operations guide](operations.md)
for the current implementation. In particular, native Terraform now owns VM
placement, the guest owner manages applications, and backups cover whole VMs.
The sections below preserve previous milestones, tradeoffs and evidence.
Earlier candidates and reviews are summarized in [the history](architecture-history.md).

**The USB possession model described in the history has been retired.**
Current [public media](operations.md#usb-image) prompts for a lab address.
The Worker requires an open gate, an eligible generation and a rotating
code before issuing a single-use grant. The image carries no lab secret.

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
- Home services work on the LAN. Use Tailscale for private remote access
  and administration. Publish only selected services through Cloudflare Tunnel.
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
The storage trial excludes disks labeled `homelab-data` from eligibility. Other
internal disks with data still need protection before a physical reinstall.

**R12. Central credential source and real-account tests (2026-12-10).** The user
wants a dedicated `skaria.cloud` 1Password vault, one GitHub bootstrap credential,
and development tests using real credentials. This replaces the plan to defer
1Password until factory and store each provider credential separately in GitHub.
The trusted acceptance test must use real providers. The proposed split below
retains credential-free unit and public PR checks.

**R13. Visible progress (2026-12-13).** Show installation, deployment, moves and
recovery in GitHub logs and retain enough evidence to diagnose failures after
cleanup. Start with timestamps and stage outcomes. A private read-only view can
reuse Worker records for the time before a runner exists.

**R14. Storage after installation (2026-12-13).** The USB chooses the OS disk.
After boot, inventory the remaining internal drives and automatically add eligible
capacity. Proposed first policy: provision blank drives only. Report existing
filesystems, arrays and unknown layouts for explicit adoption. Never infer permission
to erase data from a disk being smaller, larger or newly attached during normal use.
Recheck R11 before reinstalling a machine that now holds data.

**R15. Mixed workloads (2026-12-13).** Support whole VMs and containers inside
VMs. Factory agents get a separate VM with no management access. Keep the
hypervisor for infrastructure. Isolate more workloads when their trust differs.

**R16. LAN-first networking (2026-12-22).** VMs and containers can reach the
internet and shared services by default, including a shared MCP server. No
per-endpoint allowlists. Keep administrative access private and retain local
recovery. Revisit isolation for workloads that need it.

## Build status

On `6284e8c`, the [host runner](https://github.com/Skarian/homelab/actions/runs/49433037461)
booted the virtual PC outside the tailnet. The enrollment Worker dispatched a
[fresh deployment runner](https://github.com/Skarian/homelab/actions/runs/49433996769)
that joined Tailscale and configured the host. This used the hosting job's temporary
token. The [ISO recovery test](https://github.com/Skarian/homelab/actions/runs/49435767928/job/152172191430)
rejected an unrelated LAN key, recovered the same enrollment key after a network
interruption and retained its identity across reboot.

In the [merge rehearsal](https://github.com/Skarian/homelab/actions/runs/49443383280),
[v1](https://github.com/Skarian/homelab/actions/runs/49444328901) stored the guest boot ID.
Merging [PR #9](https://github.com/Skarian/homelab/pull/9) triggered a
[fresh push job](https://github.com/Skarian/homelab/actions/runs/49445509035) on
`6e3375b`. Terraform made zero changes. V2 returned the same boot ID before backup
and again after a deliberate restore into a fresh VM. Both cleanup paths passed.
The temporary push routing is preserved in that commit only.
Production stays off. Keep physical installation last, after the virtual rehearsals below.

| Step | Implemented | Proven | Outstanding |
| --- | --- | --- | --- |
| 1. PR CI | `integration.yml` and `enrollment.yml` on relevant PR paths, no secrets | [connected run](https://github.com/Skarian/homelab/actions/runs/48206142330) on a PR | — |
| 2. Credentials and identity | Per-run expiring tokens; host config separate; verified SSH and TLS | Same run: impostor host key, untrusted CA, and wrong name rejected; no token left after each phase; second deploy unchanged | — |
| 3. Installer handoff | Automatic discovery Worker, smallest-disk USB helper, first-boot service, QEMU/UEFI test | [Enrollment run](https://github.com/Skarian/homelab/actions/runs/48691494754) on `664bada`: ten Worker tests; real 9.2-1 ISO claims a name without supplied machine identifiers; second VM refused with markers intact; one tied 16 GiB disk selected and all other markers preserved; Secure Boot, SSH verification, fake-key handoff, USB-token exclusion and reboot pass | Physical firmware, disks and network adapters |
| 4. External services | Real credentials, R2 and disposable trial | Independent dispatch, merge update, Tailscale join, CI SSH, DNS, Ansible, Terraform, R2 and cleanup | Personal SSH and physical credentials |
| 5. Factory and data | Native and Compose fixtures | Native workspace recovery, image rollback and live Drive restores | Scheduled native backups, automated release PRs and real Factory design |
| 6. Physical OptiPlex | Reusable USB design | Virtual only | Recovery key, dispatch, LAN, firmware, real disks and NICs |
| 7. Stateful move | Two enrolled virtual hosts | PR placement, final backup and same SSH name | Physical network and real workload downtime |

Proxbase findings that still apply: Proxmox 9 replaced `VM.Monitor` with
`VM.GuestAgent.Audit`; Debian 12's `cloud-init clean --machine-id` breaks boot, so the
template empties `/etc/machine-id`; the node needs a 64G root disk. The template
now also drops SSH host keys so each clone's key exists only after it generates one.

The move rehearsal uses independent hosts with separate Terraform state.
Both can use template ID 9001. A cluster would require distinct IDs or a
shared template.

## Proposals under discussion

These are not decisions.

### Merge-driven deployment

Implemented as [`deploy.yml`](../.github/workflows/deploy.yml) and
[`deploy/hosts.sh`](../deploy/hosts.sh). The live trial used a manual trigger. The plan check refuses unlisted deletions (`ALLOW_DELETE` names
exact addresses such as `proxmox_virtual_environment_vm.debian["probe"]`).
Each enrolled host has its own guest declarations, R2 state key and verification
result. A failed host stops the rollout before the next host changes.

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

### Credentials and live testing

Each deployment creates its own Proxmox API token with a six-hour expiry (the
GitHub-hosted job limit) and removes it on exit
([`proxmox/api-token.sh`](../proxmox/api-token.sh)). Host configuration no longer
creates tokens, and the 1Password token-writing roles are gone. The runner reaches
hosts as root over SSH (Tailscale SSH in the lab), so it has host administration
authority anyway; a restricted API token does not reduce that. Guests get an expiring
per-run SSH key through the guest agent instead of a long-lived key. Keep app secrets
and recovery credentials in 1Password. The live trial ran Ansible as root over the tailnet.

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

The [live test](operations.md#live-test) runs by explicit dispatch from trusted main
code. Its disposable Worker, store, test credentials, device, DNS and backup paths
are separate from production. It uses a dedicated R2 state key and shares provider
permissions.
Keep public PR checks credential-free and never run untrusted PR code with vault access.

SSH host keys and the Proxmox CA come from first-boot registration, authenticated by
the install generation's nonce. Deployments use them with strict host-key checking and
`https://<name>.skaria.cloud:8006/`, which matches the installer-issued certificate.
Terraform trusts the CA through `SSL_CERT_FILE` (bpg has no CA option) and still
checks the name. The fixture proves both rejections. The live trial connected using the
registered keys. Terraform uses only the API.

### Progress after USB boot

The live trial logs stage changes and retry phases to Actions. The Worker stores
last contact alongside the enrollment state. A private page is still planned.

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
missing or unreconciled restored ledger remains. Only trial Workers have been deployed. Old serial-keyed trial exports are not automatically migrated.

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

`installer/build-iso.sh` builds the image with the pinned 9.2-1 ISO and the Proxmox
assistant in a Debian container. The answer contains the recovery SSH public key for
LAN access. Tests use disposable tokens; the real image stays on the user's computer.

### State and one-time setup

GitHub runs Terraform with the S3 backend and native lockfiles in private R2
bucket `homelab-state`. Production and testing use separate keys. Timestamped
exports in `homelab-recovery` provide history within the same Cloudflare account.
The Terraform 1.14.0 trial used disposable state on R2. A competing plan failed
while another key stayed writable. After interrupting an apply at confirmation,
a fresh directory recovered the stale lock and read the previous state. Restoring
an earlier snapshot yielded a clean plan. No Proxmox operations ran in this trial.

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

### LAN addressing

Use the [stable Tailscale address](https://tailscale.com/docs/concepts/ip-and-dns-addresses)
for management. A standalone host needs a working path to the internet before
Tailscale can start. It does not need a fixed LAN address for Tailscale SSH.
First boot switches automatic installs to DHCP and updates local hostname resolution.
The [ISO trial](https://github.com/Skarian/homelab/actions/runs/49449595310/job/152219460106)
on `5b53e6b` confirmed pinned LAN SSH, local name resolution and Proxmox HTTPS
after reboot with a different lease. Guest networking still needs a live rehearsal.
Revisit stable LAN addresses for a cluster or NAS.

### Machine names

The inventory key stays fixed for Proxmox, TLS, enrollment, DNS and Terraform
state. Changing that key declares another machine. An optional `alias` gives
people a mutable Tailscale name and a CNAME pointing to the permanent record.
Deployments still use the enrolled address and pinned host keys. Test the
alias and MagicDNS on the physical pilot.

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
authorization per generation, and R2 state as implementation defaults. The
installer and SSH tests must establish feasibility before live use. Record any
necessary departure and its evidence instead of silently changing the design.

Before the physical pilot, confirm the machine, recovery access and human SSH
account. Record its DHCP address during the pilot. Before valuable data is kept, choose
acceptable data loss and recovery time, Google authentication, backup keys, and
restore procedure. Downtime tolerance does not define data-loss tolerance.

Before multi-node operation, settle cluster membership, quorum, uniform storage,
and explicit movement of stateful workloads. NAS, ARM images, GPU passthrough,
VLANs, tunnel failover, and advanced scheduling can wait. Each later design must
explain its trigger, credentials, completion check, and recovery; no framework is
needed to document these.

## Factory release contract: Home Lab side

The [first VM run](https://github.com/Skarian/homelab/actions/runs/49862742737)
loaded Pi but saw no matching file read. The [next release run](https://github.com/Skarian/factory/actions/runs/49872231800)
showed Qwen stopping without a tool call even at temperature zero.
`config/services/factory/release` pins the source commit and archive SHA-256.
Changing the pin or dispatching the ordinary connected test loads the verified
image on the disposable web VM. [The VM test](https://github.com/Skarian/homelab/actions/runs/49874117588/job/153691941338)
passed on `3823f14`. Pi read the exact hostname offline and separately received a
reply from local Qwen. Both checks ran before the VM firewall was enabled.
The host restart, firewall checks and teardown then passed. The
[next release](https://github.com/Skarian/factory/actions/runs/49894155406)
supports caching Qwen before reboot. `config/services/factory/native` pins the Debian bundle.
The [native VM](https://github.com/Skarian/homelab/actions/runs/51083890931)
ran Pi without Docker on a separate guest with its home on the data disk.
The [access test](https://github.com/Skarian/homelab/actions/runs/51092758875)
blocked node SSH, Proxmox HTTPS and probe SSH and HTTP after a cold boot.
On `ca886c7` the [replacement VM](https://github.com/Skarian/homelab/actions/runs/51139167170/job/157929961376)
restored a writable file with the original digest. Restic stayed on the runner.
The [image rollback](https://github.com/Skarian/homelab/actions/runs/51128820942/job/157915282666)
on `fb71bcb` passed offline read and cached inference on both image IDs.
The firewall exists only in the fixture. Automated updates, scheduled native
backups and real provider access remain open.

## Milestones

**Goal for the first USB boot:** only hardware-specific questions remain.
The [passing baseline](https://github.com/Skarian/homelab/actions/runs/49210793683)
installed one host, deployed one SQLite app, backed it up to Drive, destroyed the
guest, restored into v2 and checked the original record. It did not use the
production enrollment callback, a second host or a real Factory release.

Keep fast tests on relevant PRs. Use disposable infrastructure and real provider
accounts only from trusted main. Link each passing run here with its commit and
remaining limits. A skipped test or an unfinished cleanup stays open.

### 1. Prove the handoff and show progress

- [Live status and signed-out denial](https://github.com/Skarian/homelab/actions/runs/49471644739)
  and the [independent deployment](https://github.com/Skarian/homelab/actions/runs/49472586791)
  passed on `21eb55b`. The page reports the last check, not ongoing host health.
- Independent dispatch and in-place updates passed (see [build status](#build-status)).
  On `b2c84b0` the [vault dispatch credential](https://github.com/Skarian/homelab/actions/runs/51123502417)
  started the [passing Worker and ISO tests](https://github.com/Skarian/homelab/actions/runs/51123536746).
  The Worker test checks that a failed update keeps the last good commit visible.
- The ISO test checks SSH, node name resolution and Proxmox HTTPS after a
  DHCP lease change. On `78658de` the [replacement host](https://github.com/Skarian/homelab/actions/runs/51117311837)
  recovered from Drive in 15 min 39 s. With Tailscale stopped, fresh SSH and
  CA-verified Proxmox HTTPS passed through QEMU port forwarding.
  Personal SSH and denial for a second Tailscale identity remain open.

### 2. Prove recovery without the original runner

- [Fresh-runner recovery](https://github.com/Skarian/homelab/actions/runs/49478896841)
  passed on `c1fa4bf`. After apply, the first runner stopped. The next found
  exactly one matching VM, a no-change plan and a successful Drive restore.
  [Host cleanup](https://github.com/Skarian/homelab/actions/runs/49478052573)
  passed.
- On `d3c8bd6` a [signed R2 upload](https://github.com/Skarian/homelab/actions/runs/51125699255)
  stopped after 65,536 bytes. The prior state was identical, a fresh Terraform
  plan found no changes and the complete upload succeeded. Separately, a local
  Moto 5.2.7 S3 test killed Terraform 1.14.0 after 8,192 of 2,000,248 bytes.
  The stale lock blocked a fresh plan. After confirming the writer had exited
  and releasing that lock, the plan was clean and the full write succeeded.
- [Whole-host recovery](https://github.com/Skarian/homelab/actions/runs/49489525145)
  passed on `e125c42` in 735 seconds after refreshing KVM permissions for each boot.
  R2 restored enrollment closed, replay was refused, and the [replacement](https://github.com/Skarian/homelab/actions/runs/49492764125)
  recovered the SQLite record and file `probe-49489525145-1` from Drive.
  The virtual NIC stayed the same. This was one measurement with a small backup.
- [Wrong path, bad password and missing snapshot](https://github.com/Skarian/homelab/actions/runs/49472314735/job/152295440935)
  stopped startup on `c94abeb`. A valid SFTP backup restored SQLite and a file.
  Only a declared first install may initialize empty data. Surface failed and stale backups.
  [Independent cleanup](https://github.com/Skarian/homelab/actions/runs/49492892035/job/152380534675)
  deleted the trial Worker and DNS record after a successful recovery on
  `44d93d5`. A hosting runner crash was not simulated.

### 3. Prove storage and both workload types

- [Virtual storage trial](https://github.com/Skarian/homelab/actions/runs/49493390603/job/152365282708)
  passed on `7ab7f52`. Two blank disks registered once, the file survived
  device reordering and marked drives stayed untouched. The selector skipped
  smaller managed storage and picked the original OS disk. The [full ISO test](https://github.com/Skarian/homelab/actions/runs/51127604423/job/157889449025)
  on `e8ac7a2` installed onto the 16 GiB NVMe disk. The 12 GiB whole-disk
  `homelab-data` filesystem retained its file through installation and reboot.
- [VM and Compose trial](https://github.com/Skarian/homelab/actions/runs/49497461695/job/152379032834)
  passed on `cd6fb47`. A plain VM kept its boot ID when the healthy stack
  started. Its file survived stack removal and recreation.
- [Compose VM replacement](https://github.com/Skarian/homelab/actions/runs/49515365756/job/152440505827)
  passed on `f1323c9`. The runner backed up the stopped stack to local Restic.
  The new VM served the original file and the probe retained its database record.
  [Drive replacement](https://github.com/Skarian/homelab/actions/runs/51060445762/attempts/2)
  on `58270a6` took 17 min 35 s. The [source](https://github.com/Skarian/homelab/actions/runs/51070795312)
  ran the scheduled backup script against an isolated repository. The
  [replacement](https://github.com/Skarian/homelab/actions/runs/51076484860) restored
  before starting Compose and served the original marker. Both callbacks resumed
  without Terraform changes. The old NIC was refused before and after replacement.
  The production schedule stayed disabled.
  [Another replacement](https://github.com/Skarian/homelab/actions/runs/51092521772)
  on `8996d18` took 15 min 58 s. Both hosts registered without retries.
  Package installation retried once on each host and succeeded.
- [Storage placement](https://github.com/Skarian/homelab/actions/runs/49524067699/job/152470907245)
  passed on `605fc9a`. Proxmox reported the web VM's 20 GiB boot disk on
  the newly registered data drive. Stack recreation and VM recovery passed.
- [Access rehearsal](https://github.com/Skarian/homelab/actions/runs/49538281932/job/152520346700)
  verified the private Proxmox login realms and a public Quick Tunnel marker.
  The marker server returned 404 for the same path. [Recovery and cleanup](https://github.com/Skarian/homelab/actions/runs/49536684200)
  passed on `107567b`.
- [Named tunnel](https://github.com/Skarian/homelab/actions/runs/49706884199/job/153117593124)
  on `0ba8ebe` served the run ID outside Tailscale. The synthetic admin path
  returned 200 locally and 404 publicly. Real service isolation remains open.
  The [first deploy](https://github.com/Skarian/homelab/actions/runs/49707980291/job/153121239205)
  lost DNS resolution during apply. Cleanup passed. Recovery did not run.
- On `1ed8c24` both hosts completed Terraform apply and resumed without changes.
  The [original](https://github.com/Skarian/homelab/actions/runs/49721184117)
  wrote through the app alias. The [replacement](https://github.com/Skarian/homelab/actions/runs/49722812658/job/153170194469)
  restored from Drive but still saw the old alias at the DNS deadline. The next
  lookup was correct. Data verification, offline SSH and Drive and state deletion
  did not run. [Cleanup](https://github.com/Skarian/homelab/actions/runs/49720354367/job/153175261708)
  removed both DNS records and the Worker.
- [Private recovery](https://github.com/Skarian/homelab/actions/runs/49636788748/job/152872544321)
  took 874 seconds on `64bd34d`. The same SSH alias reached the replacement
  and the restored Drive record. Cleanup removed both DNS records and the Worker.
  The separate [public check](https://github.com/Skarian/homelab/actions/runs/49636788748/job/152872544519)
  failed with NXDOMAIN for the temporary tunnel name. On `17e092a` the
  [connector was ready](https://github.com/Skarian/homelab/actions/runs/49650114000/job/152920301664)
  but both the runner and Cloudflare DNS still reported the name missing.
  [Private recovery](https://github.com/Skarian/homelab/actions/runs/49650114000/job/152920301086)
  restored the Drive record in 827 seconds. Cleanup passed.
- On `d552b68` the [original](https://github.com/Skarian/homelab/actions/runs/49660557808)
  and [replacement](https://github.com/Skarian/homelab/actions/runs/49663523669)
  deployments both resumed on fresh runners. Recovery took 668 seconds.
  [Cleanup](https://github.com/Skarian/homelab/actions/runs/49659288891/job/152973276250)
  deleted both DNS records and the Worker. [Quick Tunnel](https://github.com/Skarian/homelab/actions/runs/49659288891/job/152953174583)
  returned HTTP 429 before issuing a hostname, so the full run failed.

### 4. Prove a move between two hosts

The [full replacement trial](https://github.com/Skarian/homelab/actions/runs/49730536010)
passed on `7721a1f` in the same run as the named tunnel check. Both the
[original](https://github.com/Skarian/homelab/actions/runs/49731440447) and
[replacement](https://github.com/Skarian/homelab/actions/runs/49733986208)
resumed with no Terraform changes. The same app name reached the replacement
after a cached address with 59 seconds remaining. Recovery took 751 seconds.
SQLite and the file matched the Drive snapshot. Later edits were absent.
Local SSH worked with Tailscale stopped. Cleanup removed the test backup,
VM, state, exports, both trial DNS records and Worker.

[Two independent hosts on one runner](https://github.com/Skarian/homelab/actions/runs/49537680870/job/152518230661)
passed on `d7f9eb5`. The destination refused an incomplete backup. The source
resumed, accepted another write and stopped for a final backup. The destination
restored that record and a file. The source service was inactive at verification.

[Host loss between backups](https://github.com/Skarian/homelab/actions/runs/49549644839)
passed in 590 seconds on `10e7151`. The replacement recovered the Drive
snapshot and lost the one database update and one file edit made afterward.
It used the same virtual NIC. [Per-host state recovery](https://github.com/Skarian/homelab/actions/runs/49563188692)
passed in 613 seconds on `4f6ac39`, including DNS and Worker cleanup.

[Round trip](https://github.com/Skarian/homelab/actions/runs/49563183518/job/152608223553)
on `6a7f644` restored later writes back on the original host. This used
two Proxmox fixtures and copied the test backup between them.

The [live move](https://github.com/Skarian/homelab/actions/runs/49771413873)
passed after [PR #43](https://github.com/Skarian/homelab/pull/43) merged on `4cc7bbc`.
The [source](https://github.com/Skarian/homelab/actions/runs/49772742718)
changed a database record and file after its first backup. The merge supplied
placement to the trial. Enrollment triggered the [destination deployment](https://github.com/Skarian/homelab/actions/runs/49776585951).
It stopped the source before the final Drive backup, restored both later writes
and read the record through the same SSH name with the destination key.
The source service and timer were inactive at verification. Both guests, trial
state, exports, backup, three DNS records and the temporary Worker were removed.

The stop command preceded the successful read by 16 min 28 s. That included
building the destination VM and configuring the app. Both virtual hosts ran
on one runner. The test did not measure continuous availability or exercise
the physical lab push job. The temporary setup is in `fde355c..4cc7bbc` with
the harness introduced by [PR #42](https://github.com/Skarian/homelab/pull/42).

### 5. Rehearse recovery and Factory delivery with disposable workloads

- [Live recovery](https://github.com/Skarian/homelab/actions/runs/51150035268)
  took 20 min 40 s on `cb4b6c8`. The [source](https://github.com/Skarian/homelab/actions/runs/51152484075)
  and [replacement](https://github.com/Skarian/homelab/actions/runs/51157446334)
  resumed with clean plans and matching status records. Neither reported a retry.
  The old NIC was refused before and after replacement. Drive restored the probe
  row and file without later edits. Compose served its saved marker.
  With Tailscale stopped, the trial recovery key and CA-verified HTTPS worked
  through QEMU port forwarding. The run used temporary enrollment credentials
  and shared provider accounts. Personal SSH, the physical USB enrollment
  credential and LAN access remain untested.
  The tunnel blocked the synthetic admin path. Cleanup removed trial backups,
  guests, state, exports, both DNS records and the Worker.
- A [separate integration run](https://github.com/Skarian/homelab/actions/runs/51150040476)
  on the same commit recovered the native workspace, restarted Proxmox and
  verified offline file reading and cached inference on the web VM before teardown.
  Factory ran only in this fixture. Access to a real model provider remains open.
- [Temporary isolation](https://github.com/Skarian/homelab/actions/runs/49579220273/job/152665651923)
  passed on `edf31b6`. Guest connections to node SSH, Proxmox and the probe
  timed out only while the bridge filter was active. Node-initiated SSH worked.
- [Native Proxmox firewall](https://github.com/Skarian/homelab/actions/runs/49594675578/job/152721280515)
  passed on `86023f2`. After a cold VM start, HTTP to the probe worked.
  SSH on that same IP and both management ports timed out.
- [Proxmox host restart](https://github.com/Skarian/homelab/actions/runs/49615103123/job/152811476542)
  passed on `4ae37b7` after an earlier guest kernel panic. Both VMs started
  automatically and kept their data. The fixture refreshed changed DHCP
  addresses in SSH, the probe alias and the allow rule before checking access.
  [Dynamic lookup](https://github.com/Skarian/homelab/actions/runs/49637264457/job/152874220423)
  passed on `5bc15c3`. The probe now looks up its current IP on demand.
  The restrictive firewall rules above were disposable experiments.
- After the pilot, automate Factory release PRs and test the chosen agent,
  model and rollback path. The fixtures prove only the delivery mechanism.
- Keep management credentials, deployment state and backup deletion authority
  outside the agent VM. Test access to shared services such as MCP.
- Repeat the full rehearsal if the installer or deployment changes before the pilot.

### 6. Physical pilot

Start with host enrollment and recovery on `node01` (alias `delphi`). Verify
personal Tailscale SSH and denial for an unauthorized identity. Decide the
Factory application and model setup after the platform proves reliable.

Use one expendable x86 PC with no valuable disks attached. Confirm actual USB
media, firmware boot order, Secure Boot, NIC and disk enumeration, router behavior,
power cycles and unattended restart. With Tailscale off, find the host from a
laptop, verify recovery SSH and Proxmox HTTPS, and record how to reach the
LAN address if the usual name still resolves to the Tailscale address.
The Radxa needs a separate ARM onboarding path.

After the pilot, use one `service.skaria.cloud` name per web service. Point
router DNS overrides at shared Caddy for local HTTPS. Use Tailscale for remote
private access and Cloudflare Tunnel for explicitly public names. Verify the
same URL at home and away, and local access during an internet outage.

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
