## Proxmox host configuration

`playbooks/bootstrap-proxmox.yml` is repeatable host configuration, run by
[`deploy/node.sh`](../deploy/node.sh) on every deployment:

- the Debian guest template (VM 9001, built by `prepare-template.sh`)
- Proxmox RBAC for Terraform: role `TerraformUser`, group, and user `terraform@pve`

It creates no long-lived API token. Each deployment creates a token for itself with
[`proxmox/api-token.sh`](../proxmox/api-token.sh), removes it on exit, and sets an
expiry of six hours (the GitHub-hosted job limit) in case the runner disappears.
Ansible reaches hosts as root over SSH with verified host keys, and Terraform verifies
the API certificate against the node CA. Neither path disables verification.

The [connected test](../tests/proxmox/README.md) runs this configuration and
the deployment entrypoint on a disposable Proxmox node.
