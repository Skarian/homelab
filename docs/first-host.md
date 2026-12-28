# From an empty lab to a first VM

Each machine is an independent Proxmox host. Git names the hosts, places VMs
and records the changes you approved. Proxmox runs them. A broken dashboard
doesn't have to take a running VM or its backups down with it.

## Before using the USB

1. Start with local `homelab doctor` in your own fork. Use
   `homelab doctor --providers` if you need to check sign-ins. Review
   the access and change prompts in [`homelab init`](credentials.md) and the
   [provider setup](operations.md#one-time-setup) together. Check the
   repository, the protected main-only environment, job permissions, vault
   access, tailnet policy and ownership of the DNS names. Verify that
   `config/domain` matches the domain shown by setup before enrollment.
   Keep `LAB_ENABLED`
   off while testing. A successful pull request or a manual rehearsal
   doesn't authorize a production install.
2. Verify you can open the installer Login on your phone and the recovery
   vault from a second device. Check that you hold the private key matching
   the **LAN recovery** public key in the vault. In a private terminal,
   compare the two SHA256 fingerprints below. Use a trusted public-key
   copy. Neither file belongs in Git or Actions. Use these commands in
   PowerShell or a macOS terminal. Stop if either command fails.

   ```bash
   ssh-keygen -y -f ./recovery-key | ssh-keygen -lf -
   ssh-keygen -lf ./trusted-recovery-key.pub
   ```

3. Run **Enrollment preflight** on main. After approving the recovery vault,
   select [the optional recovery check](operations.md#emergency-login)
   and confirm the **recovery** job passed. Check the resulting ISO run and
   the skipped **Enrollment dispatch check** jobs. Rehearse **Deploy**
   with `live_test` selected. Confirm both generations, the restored VM,
   the callbacks and the [cleanup results](operations.md#live-test).
   For [managed tunnels](operations.md#cloudflare-tunnels), include the
   existing trial tunnel ID, check a `tunnels_only` plan, and after approved
   reconciliation repeat the run to confirm it proposes zero writes.
   Run **Backup rehearsal** with `native` and `drive` to test a different
   disk layout. These use disposable machines. Real providers are involved.
4. Stop if any required check failed, the wrong account is selected or the
   recovery material is missing.
   Get approval before provisioning real credentials, changing access,
   enabling production or writing [the USB](operations.md#usb-image). Confirm the exact
   physical machine, intended erase target and connected drives separately.

## First enrollment, after approval

- In a short branch add one permanent name with `generation` 1 to
  [the enrollment inventory](../hosts.json). For the quickest path, declare
  [one disposable VM](operations.md#first-vm-on-enrollment) in the same PR.
  Use the OS drive's `local-lvm` and enable the guest agent. The enrollment
  callback will measure the host and deploy the VM without another PR.
  You can also start empty. Review the diff and checks before merging.
  Ordinary VM changes keep the same generation.
- Once the real provider setup is complete, enable `LAB_ENABLED` and run
  **Deploy** on main. Check that the correct recovery Login exists in
  1Password, the right Worker is published and its ledger matches the
  inventory using `homelab enrollment status`. Only then review and run
  [`homelab enrollment open`](operations.md#enrollment-controls).
- Use the [current installer](operations.md#usb-image) on the approved
  machine. Record the USB insertion time. Type the lab domain and compare
  the full HTTPS address with the CLI before typing `yes`. Enter the
  rotating installer code on the machine, keeping it out of agent chat.
  If replacing an old filesystem,
  choose `reuse` at the code prompt and select just the exported OS disk.
  Check the name, generation, model, size and disk identity at
  the console before confirming. Cancel on any discrepancy. A reinstall
  destroys the OS disk, including guests on its local storage.
- Follow [the status page](operations.md#watching-progress) through first
  boot, registration, Tailscale join and the Deploy callback. Check the
  verified commit and the host's SSH and HTTPS identities. A failed
  callback after a successful join usually needs a **Deploy** retry.
  After verification, use `homelab enrollment close` until the next install.
  Check the ledger before authorizing another erase. Record the time
  when the first VM answers the owner SSH login. Keep the elapsed time
  separate from the installer prompt, reboot and runner queue timings.
  Use expendable data until backup and recovery have been commissioned.

## Bring up management and backups

Place the two [platform VMs](../platform/README.md) on verified hosts in
[platform.tf](../terraform/platform.tf). Check the RAM, CPU, storage and
cache budget first. Both can start on one machine and be rebuilt elsewhere.
Changing their placement alone cannot migrate a running service.

| Step | What to verify |
| --- | --- |
| `LAB_DASHBOARDS` | Both private URLs open over Tailscale with valid certificates. Direct LAN access to the native ports stays closed. |
| `LAB_PLATFORM` | `https://home.<domain>` lists each expected host. Check a VM against its host directly. The agent's reader must be refused writes. |
| `LAB_SSO` | The owner's login works, a second identity is refused and independent emergency logins still work. |
| `LAB_VM_BACKUP` | Follow [first datastore setup](../platform/README.md#encrypted-vm-backups) once. Test a restore from `https://backup.<domain>` before trusting the schedule. |
| `LAB_MONITORING` | Check [reports and mail controls](monitoring.md) from outside the host. Mail starts muted. Test an incident and its recovery using an approved recipient. |

Use a full Deploy for commissioning. Power actions have a
[separate switch and confirmation](../platform/README.md#owner-requested-power).
A deliberate shutdown can still trigger alerts.

## Ask an agent to add a VM

For example, “Add a Debian VM called experiments on node01. Give it two
cores, 2 GiB of RAM, one 24 GiB disk and my public SSH key. Leave Delphi
alone. Open a PR and show me the capacity result.”

1. Look up the host and current guests through the reader. Check pool
   capacity, device assignments and the intended SSH key. Give the VM
   a free ID and stable name. Follow the [image guide](../images/README.md).
2. Edit `terraform/hosts/node01.tf` on a branch. Review the commit and the
   [VM proposal](operations.md#onboarding-a-host). A disposable integration
   test exercises the deployment code. It doesn't boot an exact copy of
   your home machine. Wait for **Live capacity** when applicable. Resolve
   a failure using the private diagnostic before merging.
3. The merge triggers Deploy. It checks the saved plan against live
   measurements again before applying it. Check the Actions summary,
   owner SSH, guest disk size and the next encrypted backup. Run Docker
   and manage apps, ingress and application-specific backups inside the VM.
4. Changes limited to host Terraform files run independently on affected
   hosts. For shared changes, Deploy chooses a low-impact host first.
   A failure stops the shared rollout. Fix the cause before retrying.
   For interactive backup testing use [temporary staging](staging.md).

## Normal operation

VM backups run on the hosts every night. The [monthly review](../maintenance/README.md)
collects updates for later review. A quiet repository needs no daily deploy.
Check [alerts](monitoring.md) for missing reports, backup age and problems
on the management and backup VMs. Before adding space, check
[pool membership](operations.md#additional-storage) and whether a guest
filesystem also needs to grow.

Use the [private history and restore workflow](../backups/vm/README.md#agent-recovery)
to inspect an encrypted backup on another host. If the host fails, keep the old writer offline and
[recover a workload](../backups/vm/README.md#recover-a-workload). If only
the tailnet or management VM is down, first try pinned LAN SSH and the
[emergency login](operations.md#emergency-login). Neither needs the dashboard.

## Move a platform VM

Move one role at a time. A `node` change in
[platform.tf](../terraform/platform.tf) plans a fresh VM on the new host
and a deletion on the old one. **The normal Deploy refuses that deletion.**
A failed rollout may have created the destination already.
Check both hosts and both states before retrying.

1. Pause automatic deployment. Record the source and target generations,
   VM ID and last verified commit. Preserve both state versions privately.
   Check the target's capacity and review both plans. A planned change to
   another VM is a reason to stop.
2. Stop the source, disable autostart and disconnect its NIC. Keep it
   fenced even if the host returns. Retire the old tailnet names only
   after verifying the devices. Keep the console logins and backup keys.
3. Rebuild from the reviewed configuration using the destination's own
   state. For management, check the [issuer](../platform/README.md#owner-sign-in)
   and every remote. For backup, use
   [fenced recovery](../platform/README.md#encrypted-vm-backups), verify
   the earlier points and boot an isolated restore. Never initialize a
   new store over an existing backup.
4. Obtain explicit approval to retire the old VM. Scope any authorized
   deletion to that source state and the exact address, for example
   `proxmox_virtual_environment_vm.platform["management"]`. Never set a
   standing deletion allowance. Confirm both hosts plan no changes,
   each role has a single owner, and backups and login work before
   resuming Deploy.

## Check the backup budget

A dirty bitmap lets Proxmox skip reading unchanged blocks on a running
VM. Even after a full disk scan, PBS can reuse encrypted chunks from
earlier backups. Measure stored bytes separately. A new host uses its
own encryption key, so allow space for both the old history and a fresh
copy while moving a VM.

On the backup VM, check the [Drive remote](../platform/README.md#encrypted-vm-backups)
in a private terminal. Keep the output out of public issues and logs.

```sh
sudo -u homelab-bridge /usr/local/bin/homelab-rclone \
  --config /var/lib/homelab-bridge/rclone.conf about gdrive: --json
```

Use the account's actual free bytes. Check again after the first backup,
typical changes, a heavy write day and garbage collection. Allow room
for unfinished uploads, garbage awaiting collection and Drive trash.
The trial keeps three daily points, one weekly point and one monthly point.
Agree on a budget and recovery window before enabling production pruning.
Never empty the account's trash to make a test pass.
