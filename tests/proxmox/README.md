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
