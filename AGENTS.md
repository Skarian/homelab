# Work Log

## 2026-01-12 — Proxmox Ansible Bootstrap

- Implemented idempotent Proxmox bootstrap playbook using JSON output parsing for roles, groups, users, ACLs, and tokens.
- Improved raw bootstrap steps to check/install python3 and sudo only when missing.
- Parameterized sudoers user to match `terraform_linux_user`.
- Updated token handling to avoid re-creation and write local secrets only on creation.
- Moved Proxmox inventory vars to `proxmox/inventories/group_vars/` and added per-host secrets in `proxmox/inventories/host_vars/`.
- Set token output directory to `proxmox/.secrets/` and ensured gitignore coverage.
- Added `proxmox/README.md` documenting structure, secrets, example run, and quick start.
- Moved root `justfile` into `proxmox/` and updated paths for dev helpers.

### Notes
- Deprecation warning originates from `ansible.posix` `authorized_key` importing `to_native` via deprecated path; upstream update required to remove.

### Observations
- Project direction is IaC + automation for a homelab; dev environment uses a disposable Proxmox container for local testing.
- Overall lab architecture is still evolving; no complete topology documented yet.
- Prefer `pveum` JSON output for idempotent checks to avoid fragile table parsing.
- Secrets live in gitignored per-host files under `proxmox/inventories/host_vars/`, and generated tokens go to `proxmox/.secrets/`.

## 2026-01-14 — 1Password Integration, Bootstrap Hardening, and Docs

- Implemented 1Password-backed bootstrap flow: service account token, SSH pubkey, and per-host API token/endpoint stored in 1Password.
- Removed reliance on local `.secrets/` for tokens; made endpoint writes idempotent and marked sensitive steps `no_log`.
- Added PVE Root password sourcing from 1Password with optional host_vars override.
- Updated dev startup to prefer 1Password PVE Root and removed password echo.
- Added `docs/1password.md` and reorganized documentation between `docs/` and `proxmox/README.md` for clear workflows.
- Verified bootstrap idempotency on fresh dev environment (second run changed=0).

## 2026-12-08 — Build sequence implementation (Opus)

- Connected Proxbase test now runs on PRs through `scripts/deploy.sh`, with per-run
  expiring API tokens, verified SSH host keys and Terraform TLS, and backup/restore.
- Removed the 1Password token-writing roles and the Linux automation user.
- Added the enrollment Worker (`enroll/`), USB image build, QEMU/UEFI install test,
  deploy workflow, and `docs/operations.md`. External accounts are not set up yet.
- The user cannot supply disk serials or touch devices: the OS disk defaults to
  `/dev/nvme0n1` and the Worker refuses glob filters (installer takes first match).

## 2026-12-10 — Smallest-disk installer trial

- Replaced the NVMe default with an installer-side smallest-internal-disk helper;
  exclude USB/removable drives and break capacity ties automatically by device name.
- The real ISO trial uses `enroll-test`, marked disks of different types and sizes,
  and Secure Boot. All three checks passed on `5bf6f4e`: the ISO selected one 16 GiB
  NVMe disk and preserved the tied SATA, larger NVMe and smaller USB markers.
  Automatic machine discovery was the next milestone; physical testing remains.

## 2026-12-10 — Automatic machine discovery

- Rollback checkpoint before this change: `c387798` (tested disk code `5bf6f4e`).
- The Worker binds one pending name to automatically reported NIC MACs. Service
  tags and firmware UUIDs are descriptive only. Records/deployment lookups use names.
- All three GitHub checks passed on `664bada`: ten Worker tests, real ISO discovery,
  and connected Proxmox integration. With no supplied machine serial or UUID, the
  first VM claimed `enroll-test`; a second was refused with disk markers preserved.
  Disk selection, Secure Boot, SSH verification and reboot still pass. Physical and
  live-account tests remain. Inventory keys stay stable; automatic rename is deferred.

## 2026-12-10 — Live credentials and onboarding visibility plan

- The next slice uses one dedicated `skaria.cloud` 1Password vault and a read-only
  service-account token in GitHub. Provider and Worker secrets come from that vault.
- Real-account acceptance tests use disposable resources; public PR checks retain
  fake credentials. Add visible stages from USB contact through verified deployment.
- Updated the plan and operations contract only. Vault loading, live tests and the
  proposed private Worker status page are not implemented or configured yet.

## 2026-12-13 — Vault and trusted live test

- Set up the main-only production environment and a read-only service account
  for skaria.cloud. Verified the USB, deployment and backup password references.
- Deploy now loads credentials from that vault. Its live_test option boots a
  disposable host using an isolated Worker, test tag, workspace and Drive path.
  Provider credentials and a real run remain outstanding. No physical install yet.
