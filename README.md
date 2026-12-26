# homelab

Infrastructure as code for a Proxmox home lab at skaria.cloud. Hosts install
themselves from a reusable USB, enroll through a small Cloudflare Worker, and are
configured from `main` by GitHub Actions.

## Layout

- [Host inventory](hosts.json) assigns machine names and install generations.
- [Enrollment](enroll/) binds machines to the inventory and tracks health.
- [Installer](installer/) builds the reusable USB image.
- [Proxmox](proxmox/README.md) bootstraps hosts, roles and local storage.
- [Images](images/) pins guest templates.
- [Terraform](terraform/) defines VMs with independent state per host in Cloudflare R2.
- [Platform](platform/README.md) provisions private management and backup VMs.
- [Deployment](deploy/) selects enrolled hosts and applies Terraform.
- [Backups](backups/vm/README.md) schedules encrypted whole-VM backups.
- [Tests](tests/) contain the disposable Proxmox and live replacement rehearsals.

## Docs

- [Architecture plan](docs/architecture-plan.md): decisions, design, and build status
- [Operations](docs/operations.md): one-time setup, USB image, onboarding, recovery
- [Connected test](tests/proxmox/README.md)
