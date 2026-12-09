# Homelab architecture plan

Status: implementation authorized, updated 2026-12-08. This is the working document for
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

## Testing: connected Proxbase trial

The trial lives in [`.github/workflows/proxbase-trial.yml`](../.github/workflows/proxbase-trial.yml)
and [`proxmox/tests/proxbase/`](../proxmox/tests/proxbase/README.md). It runs on the
`experiment/proxbase-actions` branch only.

On one disposable Proxmox 9.2 node created by Proxbase on a standard `ubuntu-24.04` runner:

1. The repository bootstrap playbook runs twice. The second run must retain the
   real API token it created; the token and the automation user's SSH must work.
2. A Debian template with the guest agent is prepared (fixture setup).
3. The unchanged repository Terraform clones and boots the VM with that token.
   Cloud-init installs the SSH key; guest SSH works through the automation user.
4. Ansible deploys app v1, which writes a SQLite record over HTTP; v2 is deployed,
   the process restarts, and the same record is read back.
5. Both refreshed Terraform plans report no changes; Terraform destroys the VM and
   Proxbase removes the node.

Only secret-store I/O is replaced (a temporary role instead of 1Password). The
[passing connected run](https://github.com/Skarian/homelab/actions/runs/47708810665)
took 11 min 9 s at commit `26d821c`. After removing feasibility-only steps, the same
flow [passed again](https://github.com/Skarian/homelab/actions/runs/48196993152) in
15 min 17 s at `380d090`. No custom job or boot timeouts are used.

Issues the trial found and fixed:

- Bootstrap used the wrong `authorized_key` module path; it now uses `ansible.posix`.
- Proxmox 9 removed `VM.Monitor`; the bootstrap selects `VM.GuestAgent.Audit`
  when available and reconciles an existing role's privileges.
- Debian 12's `cloud-init clean --machine-id` deletes a file systemd needs during
  boot; the template leaves `/etc/machine-id` empty instead.
- The node needed a 64G root disk, and the image cache key now includes the node
  configuration so disk changes get a fresh image.
- Guest SSH and application readiness checks avoid startup races.
  Failed runs print the guest boot console and Proxmox diagnostics.

Coverage limits (truthful as of this run):

| Area | Covered | Not covered |
| --- | --- | --- |
| Proxmox | Real x86 install, root and automation SSH; one API check verifies TLS | Our installer; Terraform TLS verification and SSH host verification |
| Bootstrap and credentials | Real bootstrap twice, retained token, automation SSH | Live 1Password; recovery after a failed credential write |
| Terraform | Repository config: clone, boot, two no-change plans, destroy | Remote state, more resource types, interrupted applies |
| Guests | DHCP, guest agent IP, cloud-init, SSH | Reboots, upgrades, other operating systems |
| Applications and data | Ansible-deployed HTTP app; SQLite record survives restart | Containers, factory, VM reboot, disk replacement, backup/restore |
| Enrollment and access | Nothing | USB, Worker handoff, Tailscale, DNS, tunnels |
| Scale and recovery | One node, normal operations | Migration, multi-node, failure recovery |
| Delivery | Experiment-branch trigger | PR checks, merge deployment, factory updates, reporting |

One passing run proves a working path; repeated-run reliability is not measured.
The current provider sets `insecure = true`; Ansible and the trial SSH configuration
disable host-key checking. The successful curl check does not establish verified
identity for those other connections. Fix and test this before using live credentials.
Physical USB boot, installer kernel, partitioning, OptiPlex NICs/disks, ARM, GPU
passthrough, and real performance remain outside this x86 virtual fixture. The first
real installation must check those before important data depends on it.

Testing direction (proposals unless noted):

- Keep one fast check entrypoint and one integration entrypoint. Never report
  fake `pveum` responses or mocked providers as Proxmox integration; provider mocks
  may supplement quick unit checks (they need Terraform 1.7+; the repo permits 1.5).
- Prefer per-run Proxmox tokens (proposal below), testing use and cleanup. If stored
  tokens remain, test recovery after Proxmox creates a token but the vault write fails.
- Enrollment failure cases use Cloudflare's local Worker runtime with controlled replies.
- Additional virtual nodes can cover migration, subject to measured runner resources.
- The [Compose container fixture](../proxmox/dev/compose.yml) remains available.
  To run it in Linux CI it would need optional OrbStack, optional `dev/.env`,
  per-run passwords/keys with a fake vault, a pinned image, loopback-only ports,
  and an API-only mode without the unconditional `/dev/kvm` mapping. Not implemented.

## Proposals under discussion

These are not decisions.

### Merge-driven deployment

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

### Credentials: proposed simplification after the Opus workshop

Use Tailscale SSH for humans and automation if the integration test proves the
required root access and file transfers, using policy that allows unattended access.
The runner then creates a separate Proxmox
API token for that run and removes it on exit. Give it an expiry that covers the
supported job lifetime, so a lost runner does not leave a permanent token. This
removes the Proxmox-token-to-1Password write entirely. It also means the runner has
host administration authority through SSH; a restricted API token does not reduce
that authority. Keep app secrets and recovery credentials in 1Password.

| Holder | Proposed access |
| --- | --- |
| Agent preparing a PR | Configuration and secret references only |
| PR checks | No lab credentials or private network access |
| Trusted main deployment | Cloudflare deployment and state-backend credentials in a main-only environment; Tailscale access through GitHub identity federation |
| Temporary runner | Tailscale SSH access and a per-run Proxmox API token; app secrets from a scoped 1Password service account when needed |
| Enrollment Worker | USB-token verifier, tag-limited Tailscale key issuer, repo-scoped workflow-dispatch credential; no 1Password access |
| Managed host or app | Its own runtime secrets in protected files; no vault-wide token |
| Recovery operator | Documented way to obtain credentials and run the same commands outside GitHub |

The factory milestone adds one read-only 1Password automation identity for app
secrets. Avoid separate vault writers just to save tokens we can recreate. Initial
account setup and recovery may require human authentication; normal deploys do not.
Document how to replace each long-lived credential. Masking alone does not make
arbitrary logs or artifacts safe.

Authenticate SSH using host keys obtained through the authenticated installer
callback or first-boot registration; test that Tailscale SSH presents those keys.
Fetch the Proxmox CA through that verified channel for Terraform TLS, with a matching
API hostname. A CA without hostname validation is insufficient. The initial
Terraform resources use only the API. Test bpg's own SSH when a resource needs it;
do not add a second SSH port or key distribution system speculatively.

### Reusable USB enrollment (protocol still to prove)

Proposed service: `enroll.skaria.cloud`, with one SQLite-backed Durable Object for
enrollment records. Deploy the approved host inventory with the Worker from main;
Git remains the desired configuration and the record store tracks installation
progress and authenticated host identity. Requires wired network and outbound internet.

1. Git declares a stable identity (Dell service tag initially), name, OS-disk selector,
   network settings, and install generation. Resolve the selector against the
   installer's reported disks; exactly one must match before returning its serial
   in the answer. This lets a host declaration choose the OS disk without wiping
   attached data disks. Reinstallation needs an explicit new generation in Git.
2. The reusable USB authenticates over HTTPS with a revocable token. The Worker
   checks the inventory and claims that generation atomically. The answer contains
   a private per-attempt credential in the first-boot URL and installer callback.
   It is a secret: answers, URLs, and fetched scripts cannot enter public logs or artifacts.
3. The installer callback records SSH host keys. The first-boot hook installs a
   persistent systemd enrollment task: it can register those same keys if the
   callback was lost, then obtain a host-scoped Tailscale join key. The host joins
   directly; no subnet router or existing lab machine is needed. Persist its
   Tailscale identity and reuse the issued key across retries. Reconcile the recorded
   device before replacing an expired key; never delete devices merely by name.
4. The Worker records the authenticated device and requests a fixed workflow on main.
   GitHub joins Tailscale independently, configures the host, uses a per-run API token,
   applies Terraform/Ansible, and checks access and health before reporting ready.

Separate destructive installation from resumable configuration. Serve the answer
at most once per generation; subsequent installer requests are refused. If the
answer response is lost or installation fails, a new generation in Git authorizes
another attempt. First-boot configuration can retry with its scoped credential,
which is retired after verified enrollment. Do not assume a missed callback means
the disk was never installed. The ISO test must establish the native fetch behavior.

The USB token proves possession, not hardware identity. A copied token plus spoofed
public identifiers could claim a pending host. Restrict newly joined devices from
accessing other lab machines, bind the deployment to the recorded Tailscale device,
and revoke a lost USB. GitHub Actions write permission is repo-scoped, not restricted
by GitHub to one workflow; the Worker itself must use a fixed workflow and ref.
Use normal HTTPS certificate validation for Cloudflare, not a pinned leaf certificate.

USB preparation: one documented command builds the image from a pinned Proxmox ISO,
repository code, and a per-USB credential on the user's computer, using a container
for the build tools if needed. Source and test images use disposable credentials;
the real credential-bearing image stays local. Occasional ISO refresh is separate
from onboarding each host. Keep a recovery SSH public key in the installer and its
private key available offline or through 1Password.

To prove before accepting: authenticated answer retrieval on the exact pinned ISO
(`--answer-auth-token` support varies), callback and first-boot delivery, retry
semantics, and booting the installed disk with the USB still inserted. Refusing a
second wipe is not sufficient if the host then stays stuck in the installer.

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
those initial authorizations. Add the unattended 1Password app-secret identity when
factory needs it. This setup is not repeated for each new machine.

Before the physical pilot, choose a DHCP reservation or declared static address
outside the DHCP pool. The installer can turn its DHCP-derived address into static
configuration; leaving it unreserved risks address conflicts.

### Machine names

A name in inventory sets the hostname, Tailscale name, and DNS record; physical identity
stays separate so a rename does not recreate the host. `ssh neil@worker1.skaria.cloud`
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

## Existing prototype

- [Proxmox bootstrap](../proxmox/playbooks/bootstrap-proxmox.yml): automation user,
  SSH, sudoers, Proxmox role/ACLs, and API token; the secret store is a selectable role.
- [1Password integration](1password.md): uses a service-account token from the local
  CLI session and a shared PVE Root credential (not presumed to be the future model).
- [Terraform](../terraform/main.tf): one VM cloned from a template; endpoint and token
  are input variables. VM migration (`migrate`) is not enabled.
- [Development container](../proxmox/dev/README.md): macOS/OrbStack Proxmox container.
- No merge deployment, installer pipeline, guest image pipeline, or backup workflow exists.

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
   when one image installs two approved virtual identities, refuses an unknown
   identity, preserves a marker on a second disk, passes a private credential to
   first boot, and boots the installed disk with the image still attached. Fast
   Worker tests cover ambiguous disks, duplicate claims, lost callbacks, and missing
   enrollment state. No installer fork or generic provisioning framework.

4. **Connect the real external services on a disposable machine.** Set up the
   Worker, Tailscale policy, DNS access, and independent state. Exercise the actual
   image from trusted main code against isolated test identities and state, with no
   existing lab node. Prove Tailscale SSH root access and Ansible file transfer.
   Then connect merge/enrollment triggers to the same deployment entrypoint. Done
   when named SSH and the sample app work, an update preserves data, a fresh runner
   reuses remote state, competing Terraform writers are locked out, and cleanup
   removes the test resources. Report the verified commit per target.

5. **Test factory and data recovery in a guest.** Home Lab provisions its VM; the
   separate factory repo supplies a pinned release and detailed agent tests. Add
   unattended 1Password access for its secrets, persistent disks, and application-aware
   backup to Google Drive. Done when a factory update reaches a disposable guest
   through a Home Lab PR, its service check passes, and a backup restores into a
   fresh guest. Test local-model connectivity with a stand-in; real GPU behavior
   needs its own hardware check. Keep state and enrollment exports recoverable too.

6. **Onboard one physical OptiPlex.** Record its actual disk and network identity.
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
