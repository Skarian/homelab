# homelab

Infrastructure as code for a Proxmox home lab on your own domain. Hosts install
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

## Start here

1. Fork this repository into your personal GitHub account, enable Actions
   and clone your fork. Use its trusted `main` branch.
2. [Sign in to the provider CLIs](docs/credentials.md#what-you-need-once).
   Run `.\lab.ps1 setup` on Windows or `./lab setup` on Linux or macOS.
   Pick your Cloudflare domain and review the vault names before approving.
   Add `--staging` if you want a separate staging environment.
3. [Walk through the first host, a VM change and recovery](docs/first-host.md).
   [Check the virtual tests](tests/proxmox/README.md) and
   [rehearse a restore](backups/vm/README.md) before enabling the lab.

See [monitoring](docs/monitoring.md), [maintenance](maintenance/README.md)
and [interactive staging](docs/staging.md) for day-to-day work.
The [earlier architecture plan](docs/architecture-plan.md) records the original design.
