# Architecture history

Earlier proposals and reviews, kept for their reasoning. None of this is a decision
unless [the plan's decision record](architecture-plan.md#decision-record) says so.

## Timeline

- **2026-12-05 — Candidate A (hosted deployment).** GitHub runs deployments over
  Tailscale; per-host installer media. Its hosted-execution idea was later adopted
  (R02); its other details remain proposals.
- **2026-12-05 — Candidate B (local controller).** An Opus 5.5 review proposed a
  local controller pulling from Git, possibly on the Radxa. The user questioned
  the Radxa's reliability.
- **2026-12-05 — Controller failure review.** A second Opus review withdrew the
  Radxa controller recommendation and favored hosted deployment with independent
  state and a laptop recovery path.
- **2026-12-06 — Direction set.** The user chose a public repository, GitHub-hosted
  runners, a reusable USB, Cloudflare Workers enrollment, Tailscale SSH, and a
  separate factory repository (R01–R09).
- **2026-12-06 — Test host research superseded.** Simulated infrastructure is
  acceptable, but real Proxmox coverage must be kept. The Proxbase trial followed.

## Candidate A: GitHub applies changes over Tailscale

- Hosted runners deploy; Proxmox on x86 hosts; related containers and data in small
  Debian VMs with Docker Compose, with the VM as the unit of placement. The Radxa runs
  compatible ARM services outside the Proxmox cluster.
- The physical LAN carries cluster and migration traffic; Tailscale provides management.
- HCP Terraform (local execution) was the candidate state and locking service, pending
  a pricing and limits check, with an independent export.
- Merge deploys the exact main commit. One deployment at a time. Ansible enrolls hosts,
  Terraform manages VMs and selected Cloudflare/Tailscale resources, Ansible configures
  guests. A scheduled run (proposed every 15 minutes) retries enrollment and reconciles drift.
- Credentials: a scoped 1Password service-account token in a GitHub environment, GitHub
  OIDC for Tailscale, private SSH keys only with the deployment identity, per-target
  runtime secrets. Google refresh tokens must be persisted when replaced, not overwritten.
- Installer: a per-host remastered ISO with an answer file, console password hash, the
  automation public key, and a one-use Tailscale key; no vault token. Hardware IDs are
  not proof of identity. Superseded by R03 (one reusable USB).
- Guests: a pinned Debian cloud image, cloud-init for identity, Ansible for Docker and
  services; no golden image initially. Changing the base image affects future VMs only.
- Access conventions considered: `app.skaria.cloud` via Cloudflare Tunnel and
  `app.internal.skaria.cloud` via Tailscale.
- Tradeoff: trusted GitHub code has broad lab authority, so protecting main is part of
  the trust model.

## Candidate B: local controller pulls from Git

- A dedicated local controller polls main with read-only Git access, holds the scoped
  1Password identity, and keeps Terraform state locally with encrypted backups.
- A generic installer fetches answers from the controller over the LAN, avoiding baked-in
  tokens, but it depends on the controller running and needs server authentication,
  enrollment windows, and replay protection.
- The controller is a first-machine exception bootstrapped from the laptop, and its
  failure pauses deployment and enrollment.
- Review qualifications: a local controller still runs main's code with full authority;
  a timer does not reduce 1Password use by itself; Google Drive is the off-site tier, not
  the only copy; 4.5 TB of capacity does not mean 4.5 TB must be uploaded.

## Controller failure review

Conclusions kept as design inputs:

- Separate responsibilities: Git for desired state; an independent durable backend for
  Terraform state (with locking, history, exports), plus durable storage for enrollment
  records and pinned SSH identities; 1Password for credentials and recovery; a replaceable
  executor. The Radxa may do optional work but must not hold the only copy of anything.
- GitHub concurrency groups do not coordinate a laptop writer, and a Terraform lock does
  not cover Ansible phases. The whole deployment needs one-writer coordination.
- Recovery contract: if the executor dies mid-change, compare real inventory with state
  before acting again; disable the old writer before takeover (revoking vault access does
  not revoke credentials it already retrieved); remote state does not record every in-flight
  change; on whole-lab loss, verify actual absence before recreating stateful resources.
- An Opus variant used a per-host answer file on a USB partition; it still needs per-host
  media preparation and was not adopted.
- Tailscale subnet routers on several hosts could reach new LAN machines; the first machine
  still needs another route. A tunnel connector is useful only if its backend is reachable.
- A standby controller is optional, and external state is a recommendation, not a
  prerequisite. No claim was made that the Radxa is reliable or unreliable.

## Review finding: VM movement and disk ownership

With the pinned bpg/proxmox 0.91.0, `migrate` defaults to false, so a node change recreates
the VM. A move design needs explicit migration, plan checks for unintended destruction, and
tests on real storage and networking. A separate data disk is not kept automatically when
its VM is destroyed, and `prevent_destroy` disappears with its configuration, so it does not
replace plan-level policy and backups. A three-OptiPlex cluster depends on always-on
availability and the NAS decision; it was not selected.

## Test host research (superseded 2026-12-06)

Before simulated infrastructure was accepted: local spare hardware and dedicated rentals
were declined; Hetzner Cloud lacks nested virtualization; Scaleway Elastic Metal and Vultr
Bare Metal offer hourly automated servers (unmeasured); Vast VM nesting was unverified;
Cloudflare Workers cannot host Proxmox. No paid host was ordered.

## Proxbase trial runs (2026-12-06)

- [First run](https://github.com/Skarian/homelab/actions/runs/47696537241): one Proxmox node
  on `ubuntu-24.04`, API and SSH, and a CirrOS guest booted with KVM (node creation took 3 min
  19 s, no cache). Terraform stopped because the trial made its copied lockfile read-only, a
  setup error.
- The user rejected arbitrary limits. Custom job, step, and boot deadlines, duplicate preflight
  gates, forced cold installs, serialization, and the read-only lockfile were removed.
- [Corrected run](https://github.com/Skarian/homelab/actions/runs/47697508580): real bpg 0.91.0
  create, update, refresh, and destroy, no-change plans, nested guest boot, and cleanup all passed,
  using a separate Terraform configuration.
- [Connected run](https://github.com/Skarian/homelab/actions/runs/47708810665) at `26d821c`: the
  real bootstrap and repository Terraform, an application update with persistent data, and
  cleanup, in 11 min 9 s. Continuous diagnostic polling and provider debug logging had been
  replaced by failure-only diagnostics before this run.
- Proxbase supplies its own installer answers and first-boot hook, so it does not test our
  USB enrollment path. That limits coverage but does not rule it out for post-install integration.

Sources: [bpg development VM](https://bpg.sh/docs/guides/dev-proxmox-unattend-script/),
[pinned provider migration setting](https://github.com/bpg/terraform-provider-proxmox/blob/v0.91.0/docs/resources/virtual_environment_vm.md),
[Terraform lifecycle](https://developer.hashicorp.com/terraform/language/meta-arguments/lifecycle),
[Terraform state locking](https://developer.hashicorp.com/terraform/language/state/locking),
[GitHub workflow concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency),
[GitHub runner limitations](https://docs.github.com/en/actions/concepts/runners/github-hosted-runners),
[HCP Terraform execution modes](https://developer.hashicorp.com/terraform/cloud-docs/workspaces/settings),
[Proxmox automated installation](https://pve.proxmox.com/wiki/Automated_Installation),
[Restic via rclone](https://restic.readthedocs.io/en/stable/030_preparing_a_new_repo.html#other-services-via-rclone),
[Tailscale subnet-router HA](https://tailscale.com/docs/how-to/set-up-high-availability).
