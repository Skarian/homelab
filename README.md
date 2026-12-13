# homelab

Infrastructure as code for a Proxmox home lab at skaria.cloud. Hosts install
themselves from a reusable USB, enroll through a small Cloudflare Worker, and are
configured from `main` by GitHub Actions.

## Layout

- [`hosts.json`](hosts.json): machine names and install generations; hardware is discovered
- [`enroll/`](enroll/): enrollment Worker, USB image build, and installer boot test
- [`proxmox/`](proxmox/README.md): repeatable host configuration (template, RBAC)
- [`terraform/`](terraform/): guests, with remote state and locking in Cloudflare R2
- [`apps/probe/`](apps/probe/): sample application with SQLite data and backups
- [`scripts/`](scripts/): `deploy.sh` (one entrypoint for CI, main, and recovery) and
  `deploy-lab.sh` (real-lab access, DNS, reporting, exports)

## Docs

- [Architecture plan](docs/architecture-plan.md): decisions, design, and build status
- [Operations](docs/operations.md): one-time setup, USB image, onboarding, recovery
- [Connected test](proxmox/tests/proxbase/README.md)
