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

1. Run `homelab doctor` from any folder to check your local tools. No local
   Git clone is required. Git is optional unless you edit files in a clone
   directly. Run `homelab doctor --providers` if you want to check provider
   sign-ins before setup.
2. Run `homelab init` from any folder. With no linked lab yet, setup lets you
   create a new public GitHub repository under your personal `github.com`
   account (default `homelab-config`, containing neutral `config/domain`,
   trial-only `config/tunnels.json`, `terraform/placement.tf`, empty `{}`
   `hosts.json`, `README.md` and 13 thin caller workflows pinned to one exact
   upstream Git SHA in `Skarian/homelab`) or connect an existing repository
   you own. You add your own VM Terraform files later. Setup asks separately
   before adding GitHub CLI OAuth `workflow` scope (`gh auth refresh --hostname github.com --scopes workflow`)
   if needed, creating the public repository, saving the verified link locally
   (`~/.config/homelab/repository.json` with name and GitHub ID only), reading
   providers, reading 1Password vaults and applying the final plan. Protected
   `production` and `staging` environments and credentials stay on your
   repository. Use `homelab init --new NAME --dry-run` (also works with
   `--allow-providers --json`) to preview repository creation alone, or
   `homelab init --dry-run` to stop after the setup plan. If creation stops
   after GitHub returns the repository ID, the CLI saves that ID in
   `~/.config/homelab/creating.json` so `homelab init --new NAME` can resume
   while the initial seed stays untouched. Failed creation requests are never
   retried automatically. Rerun `homelab init` to resume or check a linked
   lab. Add `--staging` for a separate staging environment.
3. Run `homelab host add node01` to propose your first host in a public pull
   request against `main` using a permanent name you are comfortable sharing.
   Review and merge it on GitHub.
4. Run `homelab preflight` for first-time verification. It checks recovery
   access and runs the installer, live replacement and encrypted restore
   rehearsals on that commit using disposable machines and real providers.
   Allow several hours, and rerun it to resume an interrupted check.
5. Once preflight passes, run `homelab activate` for first-time launch. It
   publishes enrollment for your first host, verifies the gate is closed and
   turns on deployments for future merges to `main`. See the
   [first-host walkthrough](docs/first-host.md).
6. On Windows or macOS, run [`homelab usb download`](docs/cli.md#usb-and-enrollment)
   to download and verify the isolated generic installer. Enter your lab
   address at boot, open enrollment only for the intended machine and type
   the rotating 1Password code yourself at its console.

To manage an existing lab from a second computer, install the CLI and run
`homelab connect [OWNER/REPO]`. It uses only GitHub to verify ownership and
lets you save the repository link locally. Pass `--repo owner/name` to
override the repository for one command. On day two, add another host with
`homelab host add NAME`, merge the pull request to `main`, wait for Deploy to
finish, check `homelab enrollment status` and open enrollment when ready, then
follow the lab with `homelab status` and `homelab health --live`.

`homelab update` updates only the CLI and makes no automated repository
updates. To update your lab repository manually, choose a trusted release
commit from `Skarian/homelab` `main`, check all 13 caller files plus workflow
input and event compatibility, and review inventory, Terraform, host files,
platform placements, tunnel routes and domain changes before merging. A raw
SHA from someone else's fork is insufficient. See the
[command guide](docs/cli.md), [monitoring](docs/monitoring.md),
[maintenance](maintenance/README.md) and [interactive staging](docs/staging.md)
for day-to-day work. The [earlier architecture plan](docs/architecture-plan.md)
records the original design.
