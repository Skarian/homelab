# homelab

Infrastructure as code for a Proxmox home lab on your own domain. Hosts install
themselves from a reusable USB, enroll through a small Cloudflare Worker, and are
configured from `main` by GitHub Actions.

## Layout

- [Homelab CLI](docs/cli.md) guides setup and provides the same commands on macOS, Windows and Linux.
- [Diagnose a failure](docs/diagnostics.md) with `homelab logs` on the computer that ran the command.
- [Host inventory](hosts.json) assigns machine names and install generations.
- [Enrollment](enroll/) binds machines to the inventory and tracks health.
- [Installer](docs/operations.md#usb-image) prepares a reusable, lab-independent USB image.
- [Proxmox](proxmox/README.md) bootstraps hosts, roles and local storage.
- [Images](images/) pins guest templates.
- [Terraform](terraform/) defines VMs with independent state per host in Cloudflare R2.
- [Platform](platform/README.md) provisions private management and backup VMs.
- [Deployment](deploy/) selects enrolled hosts and applies Terraform.
- [Backups](backups/vm/README.md) schedules encrypted whole-VM backups.
- [Tests](tests/) contain the disposable Proxmox and live replacement rehearsals.

## Start here

Install the CLI from [GitHub Releases](https://github.com/Skarian/homelab/releases)
with Node.js 22.18 or later and npm. The bundle contains compiled JavaScript
and has no runtime package dependencies.

```sh
npm install --global --ignore-scripts https://github.com/Skarian/homelab/releases/latest/download/homelab.tgz
```

1. Fork this repository into your personal GitHub account, enable Actions,
   clone your fork and run `homelab doctor` from its trusted `main` branch.
2. Review any missing tools first. To [check provider sign-ins](docs/credentials.md#what-you-need-once)
   without listing vaults, use `homelab doctor --providers`. If already signed
   in, go straight to `homelab init`. It explains each batch before accessing
   provider settings, reading lab credentials and applying the plan. Use
   `homelab init --dry-run` to stop after the preview.
   Add `--staging` if you want a separate staging environment.
3. For an empty inventory, run `homelab host add node01`. Review the public
   change on GitHub and merge it when ready. Use a permanent name you are
   comfortable sharing. The command leaves local files alone.
4. Run `homelab preflight`. It checks recovery access and runs the installer,
   live replacement and encrypted restore rehearsals against that commit on
   disposable machines. The trials use real providers and can take hours.
   Run it again to pick up an interrupted check.
5. Once those checks pass, review `homelab activate`. It publishes enrollment
   for your first host and verifies the gate is closed before enabling
   deployments on future merges. See the [first-host walkthrough](docs/first-host.md).
6. On Windows or macOS, use [`homelab usb download`](docs/cli.md#usb-and-enrollment)
   to get and verify the generic installer. The USB asks for your lab address
   at boot. Only open enrollment for the intended machine, and enter the
   rotating 1Password code yourself at its console.

After enrollment, run `homelab status` or `homelab health --live`.
Use `homelab update` to upgrade the CLI. See the [command guide](docs/cli.md),
[monitoring](docs/monitoring.md), [maintenance](maintenance/README.md)
and [interactive staging](docs/staging.md) for day-to-day work.
The [earlier architecture plan](docs/architecture-plan.md) records the original design.
