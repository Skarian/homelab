# Connected Proxmox test

[`integration.yml`](../../../.github/workflows/integration.yml) runs on pull requests
that change deployment code (not documentation). It uses one disposable Proxmox 9.2-1
node from Proxbase v0.4.2 on a standard GitHub runner, Terraform 1.14.0, and bpg
provider 0.91.0. It needs no repository secrets and never reaches the lab.

1. Trust comes from the fixture: Proxbase pins the node's SSH host key during its own
   install and exports the node CA. A different host key is rejected.
2. [`scripts/deploy.sh`](../../../scripts/deploy.sh) runs as in production: host
   configuration (template and RBAC), a per-run API token, a Terraform plan that
   refuses unlisted deletions, apply, then the sample app (v1 writes a SQLite record
   over HTTP). The guest's host key comes from the guest agent through the verified
   node, and Ansible uses an expiring per-run key installed the same way.
3. Terraform rejects the API certificate when the CA is untrusted and when the
   endpoint name is not in the certificate.
4. A second deployment must report no host or Terraform changes; app v2 reads the
   same record after its restart.
5. Terraform destroys the VM. After each step, no API token remains.

Failed runs print the guest boot console and Proxmox diagnostics. There are no custom
boot deadlines or step timeouts; GitHub's job limit applies.
