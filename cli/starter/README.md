# Homelab configuration

This public repository stores the declarative configuration for your personal
Proxmox homelab. Passwords and keys stay in your 1Password vaults and GitHub
environment secrets, outside repository files.

## What starts in this repository

- `hosts.json` begins as `{}` and lists your enrolled Proxmox hosts and
  install generations as you add them.
- `terraform/placement.tf` defines `locals` `placement` with `management = null`
  and `backup = null`. `homelab feature enable` opens a pull request that puts
  an enrolled host name here when a feature needs one of these VMs.
- `config/tunnels.json` starts with the dedicated `trial` entry for managed
  Cloudflare tunnels.
- `config/domain` stays neutral because GitHub repository variable
  `LAB_DOMAIN` is authoritative.
- `.github/workflows/` holds 13 thin caller workflows pinned to one exact
  upstream release commit SHA in
  [Skarian/homelab](https://github.com/Skarian/homelab).

Add your own VM definitions under `terraform/hosts/<name>.tf` later once you
enroll hosts.

## Getting started

1. Run `homelab init` from any folder to connect Cloudflare, Tailscale and
   1Password and verify your credentials on `main`.
2. Run `homelab host add node01` to open a pull request declaring your first
   host, then review and merge it on GitHub.
3. Run `homelab preflight` for first-time verification on disposable
   infrastructure, then `homelab activate` to publish enrollment and turn on
   future deployments from `main`.
4. Download the isolated installer with `homelab usb download`, check
   `homelab enrollment status`, and open enrollment only when the target
   machine is ready.

## Day-to-day management

- Link another computer with `homelab connect [OWNER/REPO]`. It checks GitHub
  ownership and lets you save the repository name and GitHub ID locally.
- Add another host on day two with `homelab host add NAME`, merge the pull
  request, wait for Deploy on `main`, check `homelab enrollment status`, and
  run `homelab enrollment open` when ready.
- See optional features with `homelab feature list` and turn one on with
  `homelab feature enable NAME`.
- `homelab update` updates only the CLI. To update your workflows later, pick
  a trusted release commit from `Skarian/homelab` `main`, check all 13 caller
  files plus workflow input and event compatibility, and update the pins
  manually. A raw SHA from someone else's fork is insufficient.

## Documentation

- [Homelab overview](https://github.com/Skarian/homelab/blob/main/README.md)
- [CLI command guide](https://github.com/Skarian/homelab/blob/main/docs/cli.md)
- [Credential setup and rotation](https://github.com/Skarian/homelab/blob/main/docs/credentials.md)
- [First-host walkthrough](https://github.com/Skarian/homelab/blob/main/docs/first-host.md)
- [Operations guide](https://github.com/Skarian/homelab/blob/main/docs/operations.md)
- [Platform VMs](https://github.com/Skarian/homelab/blob/main/platform/README.md)
- [Monitoring and alerts](https://github.com/Skarian/homelab/blob/main/docs/monitoring.md)
- [Interactive staging](https://github.com/Skarian/homelab/blob/main/docs/staging.md)
