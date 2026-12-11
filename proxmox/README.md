## Proxmox host configuration

`playbooks/bootstrap-proxmox.yml` is repeatable host configuration, run by
[`scripts/deploy.sh`](../scripts/deploy.sh) on every deployment:

- the Debian guest template (VM 9001, built by `prepare-template.sh`)
- Proxmox RBAC for Terraform: role `TerraformUser`, group, and user `terraform@pve`

It creates no long-lived API token. Each deployment creates a token for itself with
[`scripts/pve-token.sh`](../scripts/pve-token.sh), removes it on exit, and sets an
expiry of six hours (the GitHub-hosted job limit) in case the runner disappears.
Ansible reaches hosts as root over SSH with verified host keys, and Terraform verifies
the API certificate against the node CA. Neither path disables verification.

The [development container](dev/README.md) remains a local macOS fixture; its
inventory (`inventories/dev.yml`) skips host-key checks for that throwaway container.

The connected test in [`tests/proxbase`](tests/proxbase/README.md) runs this
configuration and the deployment entrypoint on a disposable Proxmox node.
