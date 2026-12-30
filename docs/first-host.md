# From an empty lab to a first VM

Each machine is an independent Proxmox host. Git names the hosts, places VMs
and records the changes you approved. Proxmox runs them. A broken dashboard
doesn't have to take a running VM or its backups down with it.

## Before using the USB

Install the Homelab CLI and run these commands from any folder on your Mac,
Windows or Linux PC. No local Git clone is required. Git is optional unless
you edit files in a clone directly. Use `--dry-run` with any setup command to
review the plan first, or pass `--repo owner/name` to target a repository for
one command. Keep `LAB_ENABLED` off until first-time activation.

1. **Check the computer.** Run `homelab doctor` from any folder (works with or
   without a linked repository). If you want to check sign-ins early, use
   `homelab doctor --providers`. Review any proposed sign-in or tool
   installation first.
2. **Set up the lab.** Run [`homelab init`](credentials.md). With no linked
   repository yet, choose a new public `github.com` personal config repository
   (default `homelab-config`, containing neutral `config/domain`, trial-only
   `config/tunnels.json`, `terraform/placement.tf`, empty `{}` `hosts.json`,
   `README.md` and 13 thin caller workflows pinned to one exact upstream Git
   SHA in `Skarian/homelab`) or an existing owned repository. You add your own
   VM Terraform files later. Approve adding GitHub CLI OAuth `workflow` scope
   (`gh auth refresh --hostname github.com --scopes workflow`) if needed,
   approve repository creation and choose whether to save `{repo, id}` locally
   in `~/.config/homelab/repository.json`. Then approve provider reads,
   1Password vault reads and the setup plan. Use
   `homelab init --new NAME --dry-run` (also supports `--allow-providers --json`)
   to preview repository creation alone. If creation stops after GitHub
   returns the repository ID, the CLI saves that numeric ID in
   `~/.config/homelab/creating.json` so `homelab init --new NAME` can resume
   while the initial seed stays untouched. Failed creation requests are never
   retried automatically. Review the
   [Tailscale changes](operations.md#one-time-setup) and follow the provider
   consent prompts. Rerun `homelab init` from any folder to resume or check a
   linked lab. If an earlier setup stopped in another repository, `init --new`
   offers to [move that lab](credentials.md#move-an-unfinished-lab). Keep the
   private LAN recovery key outside Git.
3. **Choose the first host.** If the inventory is empty, run
   `homelab host add node01` with your preferred permanent name. This opens
   a public pull request for one host at generation 1 with no VMs against
   GitHub's `main` and leaves local files untouched. Review the diff and checks
   and merge it. Rerunning finds a matching proposal or an already declared
   name. For a first VM at enrollment, add
   [a VM declaration](operations.md#first-vm-on-enrollment) to the branch before
   merging. An OS drive on `local-lvm` and an enabled guest agent are
   sufficient. Keep the same generation for VM changes.
4. **Rehearse on that commit (first-time verification).** Run
   `homelab preflight`. Confirm that you can open the installer Login on your
   phone and reach the recovery vault on a second device. Choose your recovery
   key. Local OpenSSH checks it against the saved public key. Enter the
   passphrase directly into OpenSSH. The private key stays on this computer.

   The CLI verifies the saved credentials, creates or reuses two
   [recovery test logins](operations.md#emergency-login) and checks that
   the enrollment token can dispatch the installer test. It follows that
   virtual install, the [two-generation live trial](operations.md#live-test)
   and a native encrypted Google Drive backup and restore on a different
   disk layout. It also prepares the [dedicated trial tunnel](operations.md#cloudflare-tunnels).
   The machines and backup data are disposable. The recovery test items,
   managed trial tunnel and DNS record persist. Allow several hours and
   real provider usage. Inspect any failed cleanup in the linked run.

   Run `homelab preflight` again after an interruption. The CLI looks up
   matching runs by their saved IDs in the private setup record. It can
   follow an in-progress run and repeat a failed check. A new commit or
   changed settings require a new rehearsal.
5. **Publish enrollment (first-time launch).** Run `homelab activate`. Check
   the domain, host and commit and approve the first deployment. It needs
   exactly one first-generation host. The CLI checks the required jobs on the
   same revision and the workflow checks your saved approval. The runner
   verifies the emergency Login and publishes the Worker. The CLI checks
   the live revision, empty ledger, pending host and closed enrollment
   gate before setting the repository variable `LAB_ENABLED=true`.
   This turns on future deployments from `main`. An interrupted run can
   be checked again with `homelab activate`. Stop if a check reports
   a different deployment or an unexpected enrollment record.

## First enrollment, after approval

- Run `homelab usb download` and write the verified
  [installer](operations.md#usb-image) to the intended USB. Check
  `homelab enrollment status` and verify the emergency Login is
  available in your recovery vault. Review the exact physical machine
  and connected drives before using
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

Run `homelab feature list`, then turn on one feature at a time with
[`homelab feature enable NAME`](cli.md#turn-on-features). If a feature needs
one of the [platform VMs](../platform/README.md) and it has no host yet, the
command opens a pull request that assigns one in `terraform/placement.tf`.
Merge it, wait for Deploy and run the command again. Both VMs can start on
one machine and be rebuilt elsewhere. Changing their placement alone cannot
migrate a running service. After each feature, check it.

| Switch | What to verify |
| --- | --- |
| `LAB_DASHBOARDS` | Both private URLs open over Tailscale with valid certificates. Direct LAN access to the native ports stays closed. |
| `LAB_PLATFORM` | `https://home.<domain>` lists each expected host. Check a VM against its host directly. The agent's reader must be refused writes. |
| `LAB_SSO` | The owner's login works, a second identity is refused and independent emergency logins still work. |
| `LAB_VM_BACKUP` | `homelab feature enable vm-backup` sets up the empty [datastore](../platform/README.md#encrypted-vm-backups). Test a restore from `https://backup.<domain>` before trusting the schedule. |
| `LAB_MONITORING` | Check [reports and mail controls](monitoring.md) from outside the host. Mail starts muted. Test an incident and its recovery using an approved recipient. |

The command runs the full Deploy each feature needs. Power actions have a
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

Once your lab is active, `homelab preflight` and `homelab activate` are done.
To add another host on day two, run `homelab host add NAME`, merge the pull
request to `main`, wait for Deploy to finish, check `homelab enrollment status`
and run `homelab enrollment open` when ready, then monitor with `homelab status`
and `homelab health --live`. To use the CLI from a second computer, install it
and run `homelab connect [OWNER/REPO]` (uses GitHub only and lets you save
`{repo, id}` locally). `homelab update` upgrades only the CLI. To update your
lab repository manually, choose a trusted release commit from
`Skarian/homelab` `main`, check all 13 caller files plus workflow input and
event compatibility, and review inventory, Terraform, host files, platform
placements, tunnel routes and domain changes before merging. A raw SHA from
someone else's fork is insufficient.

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

Move one role at a time. Changing `management` or `backup` in
`terraform/placement.tf` (or inline `node =` on older pre-split versions)
plans a fresh VM on the new host and a deletion on the old one. **The normal
Deploy refuses that deletion.** A failed rollout may have created the
destination already. Check both hosts and both states before retrying.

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
