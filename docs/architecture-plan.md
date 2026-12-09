# Homelab architecture plan

Status: discovery and design, updated 2026-12-08. This is the working document for
skaria.cloud. It separates **decisions** the user has made from **proposals** that
are still under discussion. The existing repository is a prototype, not a constraint.
Earlier candidates and reviews are summarized in [the history](architecture-history.md);
they are not decisions.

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
| Proxmox | Real x86 install, API with verified TLS, root and automation SSH | Our installer answers and first-boot hook |
| Bootstrap and credentials | Real bootstrap twice, retained token, automation SSH | Live 1Password; recovery after a failed credential write |
| Terraform | Repository config: clone, boot, two no-change plans, destroy | Remote state, more resource types, interrupted applies |
| Guests | DHCP, guest agent IP, cloud-init, SSH | Reboots, upgrades, other operating systems |
| Applications and data | Ansible-deployed HTTP app; SQLite record survives restart | Containers, factory, VM reboot, disk replacement, backup/restore |
| Enrollment and access | Nothing | USB, Worker handoff, Tailscale, DNS, tunnels |
| Scale and recovery | One node, normal operations | Migration, multi-node, failure recovery |
| Delivery | Experiment-branch trigger | PR checks, merge deployment, factory updates, reporting |

One passing run proves a working path; repeated-run reliability is not measured.
Physical USB boot, installer kernel, partitioning, OptiPlex NICs/disks, ARM, GPU
passthrough, and real performance remain outside this x86 virtual fixture. The first
real installation must check those before important data depends on it.

Testing direction (proposals unless noted):

- Keep one fast check entrypoint and one integration entrypoint. Never report
  fake `pveum` responses or mocked providers as Proxmox integration; provider mocks
  may supplement quick unit checks (they need Terraform 1.7+; the repo permits 1.5).
- Add an interrupted credential handoff scenario: real Proxmox creates a token, the
  test store rejects the write, and the retry must recover or fail clearly.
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
   credentials or network access and describe expected downtime and data movement.
2. Merging authorizes routine deployment: no second approval or personal 1Password login.
3. One trusted job pins the main commit, obtains scoped credentials, joins Tailscale
   via GitHub identity federation, and checks the live plan before applying.
   Unexpected data deletion, VM replacement, or duplicate stateful resources stop it;
   intended destruction must be explicit in the reviewed configuration.
4. It applies in dependency order, checks configuration and service health (data
   mounts, database access, routes, not just "container running"), and reports per-target
   results. The desired commit is recorded separately from the last verified commit.

Only one deployment changes the lab at a time, covering Ansible phases as well as a
Terraform state lock. Retry safe operations; check real progress before retrying an
interrupted migration. A Git revert does not reverse database changes. Scheduled runs
can detect drift but are not continuous monitoring. Running applications must not
depend on a runner.

### Credentials

Keep 1Password as the source of lab secrets, in a dedicated automation vault.

| Holder | Proposed access |
| --- | --- |
| Agent preparing a PR | Configuration and secret references only |
| PR checks | No lab credentials or private network access |
| Trusted main deployment | Service-account token in a GitHub environment restricted to main, scoped to the automation vault |
| Temporary runner | Required API/SSH credentials and restricted Tailscale access |
| Managed host or app | Its own runtime secrets in protected files; no vault-wide token |
| Recovery operator | Documented way to obtain credentials and run the same commands outside GitHub |

Prefer a read-only identity for routine deployment and separate write access for
enrollment. Masking alone does not make arbitrary log output safe. Initial setup
and credential recovery may still need human authentication. Rotation needs an
explicit procedure.

The current playbook can create a token and then fail to save it; a rerun cannot
recover the secret. Proposed: detect this, replace only the automation-owned token
once no job uses it, and verify the replacement before declaring enrollment complete.

### Reusable USB enrollment (unattended credential handoff still being designed)

Proposed service: `enroll.skaria.cloud` on Workers with durable records; code and
configuration in this repository. It admits machines and requests deployment;
GitHub configures the lab. Requires wired network, DHCP/DNS, and outbound internet.

1. A merged host declaration (identity, disk policy, network, role) permits one
   installation generation; GitHub publishes it to the service. Reinstalling a managed
   host needs a new explicit generation.
2. The USB sends its private enrollment token and machine identifiers over HTTPS.
   Unknown or already-enrolled machines get no install authorization. Claims are atomic,
   and retries resume an attempt rather than authorize another disk wipe.
3. Proxmox installs on the declared disks. First boot obtains a fresh one-use
   Tailscale key, joins a restricted enrollment tag, and reports its device identity.
4. The service triggers a fixed trusted GitHub workflow, which verifies the record
   and device, configures the host, creates and stores the Proxmox API credential,
   runs Terraform/Ansible, and checks access and health before reporting ready.

Security properties: the USB token proves possession of the USB, not machine identity;
serials and MACs prevent mistakes but are not attestation. The token is revocable and
cannot read 1Password or administer hosts. Hosts get only their own credentials. The
Worker holds a Tailscale key issuer limited to enrollment tags and a GitHub credential
limited to triggering the fixed workflow, provisioned from 1Password into Worker secrets.
If enrollment is down, new installs stop safely and existing services continue.

USB preparation: one documented command builds the image from a pinned Proxmox ISO,
repository installer code, and a per-USB credential. Losing a USB issues a new
credential and revokes the old one. Credential-bearing images never go into public
artifacts or releases; private delivery is undesigned.

To prove before accepting: authenticated answer retrieval on the exact pinned ISO
(`--answer-auth-token` support varies by release), per-install credential handoff,
disk selection, first-boot retries, and rebooting to disk with the USB still inserted.

Tailscale SSH for automation needs testing: it intercepts tailnet port 22, so Ansible
and the bpg provider may need a separate OpenSSH endpoint with automated keys and host
verification. Keep an independent local recovery path. Human access uses `accept`
(no periodic `check` prompt).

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

## Open decisions

- **D01 Deployment control:** which commands own infrastructure, guest configuration,
  and rollout; one owner per resource; drift and new-machine detection; serialization,
  retries, and what counts as success.
- **D02 Platform and workloads:** bare metal vs VMs vs containers; unit of placement;
  explicit placement vs scheduling; x86/ARM compatibility; Proxmox cluster membership,
  quorum, and maintenance.
- **D03 Credentials and trust:** issuer, scope, delivery, storage, rotation, and recovery
  for Git access, enrollment, 1Password automation, host admin, Proxmox API, Tailscale,
  Cloudflare, app secrets, Google OAuth, backup keys, and IaC state.
- **D04 Images:** host installer, guest template (upstream cloud image or golden image),
  Radxa image, and container images: where built, versioned, tested, and rolled back;
  unique host keys and machine IDs.
- **D05 Data and backups:** data ownership per service, relocation procedure, acceptable
  data loss and recovery time, app-aware vs VM backups, Google Drive authentication and
  restore tests, and what the NAS changes. Downtime tolerance does not define data-loss tolerance.
- **D06 Networking:** physical network and VLANs, direct Tailscale vs subnet routing,
  tunnel connector placement and failover, private DNS and TLS, Cloudflare Access.
- **D07 Validation and recovery:** what can be tested without hardware, upgrade
  coordination, failure reporting, recovery order after losing a host or the lab.
- **Terraform state:** an independent durable backend with locking, history, and
  exports is unresolved (product, cost, compatibility). Enrollment records and pinned
  SSH identities need durable storage too. The Radxa must not hold the only copy.

Lifecycle walkthroughs to complete (trigger, executor, inputs, credentials, state
changed, completion check, failure recovery): initial setup with nothing running;
enrolling a device; adding/updating a service; moving a stateful service; rotating a
credential; reinstalling or replacing a host; restoring from Google Drive; introducing
the NAS; rebuilding the whole lab; deploying a factory release.

## Existing prototype

- [Proxmox bootstrap](../proxmox/playbooks/bootstrap-proxmox.yml): automation user,
  SSH, sudoers, Proxmox role/ACLs, and API token; the secret store is a selectable role.
- [1Password integration](1password.md): uses a service-account token from the local
  CLI session and a shared PVE Root credential (not presumed to be the future model).
- [Terraform](../terraform/main.tf): one VM cloned from a template; endpoint and token
  are input variables. VM migration (`migrate`) is not enabled.
- [Development container](../proxmox/dev/README.md): macOS/OrbStack Proxmox container.
- No merge deployment, installer pipeline, guest image pipeline, or backup workflow exists.

## Next milestone

Define and test the local enrollment scenario against the Proxbase fixture, without
production secrets: a Worker running locally with controlled replies, the installer
credential handoff to the GitHub runner, and the interrupted-credential case. In
parallel, sketch the small factory release contract. Settle the credential handoff
and private state design before production implementation.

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
[Proxmox installer auth option](https://github.com/proxmox/pve-installer/blob/master/proxmox-auto-install-assistant/src/main.rs),
[ISO-specific auth support](https://forum.proxmox.com/threads/proxmox-backup-server-4-2-1-automated-install-auth-token-issue.186914/),
[Proxbase](https://github.com/virtbase/proxbase),
[container image source](https://github.com/LongQT-sea/containerized-proxmox),
[Terraform provider mocks](https://developer.hashicorp.com/terraform/language/tests/mocking),
[Renovate image updates](https://docs.renovatebot.com/docker/).
