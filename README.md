# homelab

Infrastructure as code for a Proxmox home lab at skaria.cloud. Hosts install
themselves from a reusable USB, enroll through a small Cloudflare Worker, and are
configured from `main` by GitHub Actions.

## Layout

- [`hosts.json`](hosts.json): machine names and install generations; hardware is discovered
- [`enroll/`](enroll/): enrollment Worker and first-boot registration
- [`installer/`](installer/): USB image builder and installer prompts
- [`proxmox/`](proxmox/README.md): repeatable host configuration (template, RBAC)
- [`terraform/`](terraform/): guests, with remote state and locking in Cloudflare R2
- [Service definitions](config/services/) use an Ansible playbook or a Compose file per service.
- [Deployment](deploy/) starts in `run.sh`, selects hosts in `hosts.sh` and applies each node in `node.sh`.
- [Guest setup](guests/) prepares SSH and storage before Ansible runs.
- [Compose backups](backups/) cover scheduled backups and individual guest restores.
- [Tests](tests/) contain the disposable Proxmox and live replacement rehearsals.

## Docs

- [Architecture plan](docs/architecture-plan.md): decisions, design, and build status
- [Operations](docs/operations.md): one-time setup, USB image, onboarding, recovery
- [Connected test](tests/proxmox/README.md)
