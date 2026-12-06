# Proxbase GitHub Actions trial

This experiment checks whether a standard GitHub Linux runner can supply our
Proxmox integration environment. It uses one disposable 4 GiB Proxmox node,
Proxbase v0.4.2, Proxmox 9.2-1, and the repository's bpg provider version 0.91.0.

The workflow runs on pushes to `experiment/proxbase-actions` that change the trial.
It only deploys disposable test workloads; it does not change `main` or connect to
the homelab. No repository secrets, 1Password login, Tailscale enrollment, or paid
runner are required.

The connected test runs this flow:

1. Create Proxmox and import Debian's cloud image with Proxbase.
2. Run `playbooks/bootstrap-proxmox.yml` twice. The test secret-store role supplies
   a disposable public key and saves the actual token created by `pveum` locally.
   Authenticate with that token and SSH as the automation user the playbook created.
3. Prepare a Debian template with `qemu-guest-agent` installed through cloud-init.
4. Run the repository's `terraform/*.tf` files unchanged, using the bootstrap token.
   Clone and start the guest, let cloud-init install its SSH key, and connect through
   the automation user's SSH jump host. Require a no-change Terraform plan.
5. Deploy application v1 through Ansible and write a SQLite record through HTTP.
6. Deploy application v2, restarting its process, and read the same record through
   HTTP. Require another no-change Terraform plan, then destroy the VM with Terraform.

There are no custom boot deadlines or step timeouts. GitHub's standard job limit
applies. Normal `terraform init` creates its lockfile in a temporary directory.

The trial caches installation images with a key that includes the node configuration,
so a disk-size change gets a new base image. Live-cluster caching stays off.
Credentials and Terraform state stay on the disposable runner.
Cleanup runs even after a test fails; the hosted runner is discarded at the end.
Failed runs print the guest boot console and Proxmox diagnostics.

This tests our real Proxmox bootstrap and VM configuration. The temporary secret
store replaces 1Password I/O, so live vault authentication is not covered. The sample
application tests deployment and database persistence across a process restart.
It does not test the factory application, containers, USB enrollment, Tailscale,
Cloudflare, machine migration, disk replacement, or backup recovery.
