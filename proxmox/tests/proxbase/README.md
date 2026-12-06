# Proxbase GitHub Actions trial

This experiment checks whether a standard GitHub Linux runner can supply our
Proxmox integration environment. It uses one disposable 4 GiB Proxmox node,
Proxbase v0.4.2, Proxmox 9.2-1, and the repository's bpg provider version 0.91.0.

The workflow runs on pushes to `experiment/proxbase-actions` that change the trial.
It does not change `main`, deploy workloads, or connect to the homelab. No repository
secrets, 1Password login, Tailscale enrollment, or paid runner are required.

Checks are reported separately in the Actions summary:

1. Install Proxmox from its official ISO; authenticate to its API and use SSH.
2. Create a stopped VM with a real virtual disk through Terraform. Require no-change
   plans, update memory, refresh, verify the API state, and destroy the resource.
3. Import a checksum-verified CirrOS image into a second VM. Require a guest userspace
   login prompt and confirmation from QEMU that KVM is enabled.

The third check must pass to claim nested guest execution. API success alone does
not establish it. A missing KVM device or CPU feature is a failed trial, not a skip
or an automatic fallback to a paid runner or software emulation.

Guest console output streams to the job log. There is no custom boot deadline or
step timeout; GitHub's standard job limit applies. Normal `terraform init` creates
the test lockfile in its temporary directory for the pinned provider version.

The trial uses Proxbase's default base-image caching. Live-cluster caching remains
off by default. Credentials and Terraform state stay on the disposable runner.
Cleanup runs even after a test fails; the hosted runner is discarded at the end.

This establishes environment capability only. Our existing Ansible bootstrap,
reusable USB enrollment, workload delivery, migrations, and backup recovery still
need integration scenarios before we can claim complete end-to-end coverage.
