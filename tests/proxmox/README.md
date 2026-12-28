# Connected Proxmox test

The [integration workflow](../../.github/workflows/integration.yml) boots a
disposable Proxbase host with three 12 GiB data drives and local Terraform
state. It uses the real deployment entry point with temporary API tokens.
The owner keys are generated for the test. No live provider access is needed.

1. Reject a false SSH key and a VM larger than the available memory and
   storage. Check that refusal leaves no new template or VM.
2. Create Delphi, record its boot ID, configuration, SSH keys and owner
   marker, then change only its Terraform address. Reject an untrusted CA
   and a certificate for the wrong host.
3. Compare native Proxmox capacity with Terraform inventory, including
   a stopped VM. Check which hardware reads and writes the auditor can make.
4. Add experiments on the thin pool with a disconnected second NIC. Grow
   the only disk from 20 to 24 GiB and extend the root filesystem. Verify
   a rejected shrink to 20 GiB leaves 24 GiB and the project marker intact.
   Compare Delphi with the untouched baseline.
5. Confirm a manual stop survives an apply. Reboot the host, verify both
   owner logins, then check that experiments cannot connect to hypervisor
   management or peer SSH. Destroy the VMs and check that the tokens are gone.
6. For image and provisioning changes, boot pinned Ubuntu from Terraform
   alone. Check the generated cloud-init data, owner SSH and sudo.

The [platform job](../../.github/workflows/platform.yml) uses the same
harness on a fresh node for PDM and PBS. See [backup recovery](../../backups/vm/README.md)
for the two-host rehearsal and [the live test](../../docs/operations.md#live-test)
for the full installer and enrollment path.

## Multi-host rollout

Run [Multi-host rollout](../../.github/workflows/rollout.yml) from Actions
to exercise the fleet driver on two standalone Proxmox installations. It
also runs on PRs that change rollout logic or this fixture. Both hosts use
VM 302 on isolated networks. The test uses temporary Git commits, per-host
local Terraform state and stand-ins for enrollment, DNS, aliases and R2.
It needs no lab access. SSH and HTTPS checks, Ansible, Terraform, Proxmox
inventory, power and guest-agent checks run against the disposable hosts.

1. Deploy both guests. With equal load, verify the hostname tie-break.
2. Start an extra VM on the first host. Push a shared change. Verify that
   the other host goes first. Pause its guest after apply, before verification.
   The rollout must fail, preserve both verified revisions and leave the
   busier host's deployment, state and VM untouched.
3. Resume the guest and retry the same commit. The first plan must show
   no VM changes. Only after verification can the peer start.
4. Change only the two host files. A Terraform provisioner in each apply
   waits for the other after its VM update. A sequential run times out.
   Check both updates and compare guest boot and machine IDs with the
   baseline. Every round must revoke the temporary Proxmox API tokens.

The workflow removes both clusters on exit. It tests orchestration on
virtualized hardware. Production DNS, R2 locking and Tailscale connectivity
are separate checks.
