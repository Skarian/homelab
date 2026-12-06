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

The trial disables image and live-cluster caches. Credentials and Terraform state
remain on the disposable runner. Cleanup runs even after a test fails; the hosted
runner is also discarded at the end. No disk images or credential files are uploaded.

This establishes environment capability only. Our existing Ansible bootstrap,
reusable USB enrollment, workload delivery, migrations, and backup recovery still
need integration scenarios before we can claim complete end-to-end coverage.
