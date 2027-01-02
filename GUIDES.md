# Guides

Your config repo, such as `homelab-config`, defines your servers and VMs. Each
folder in `servers/` is one Proxmox server, and each `.tf` file in it, except
`server.tf`, is one VM.

Run every command here on your own computer, from your config repo's folder.
Your computer needs to be connected to Tailscale. Commands starting with `ssh`
run on the server they name.

Replace anything in `<` and `>` with your own, without the brackets:

- `<domain>` is your homelab's domain.
- `<server>` is a server's name, which is also its folder's name.
- `<vm>` is a VM's name, which is also its `.tf` file's name.

## Make the USB

One USB installs all your servers.

1. Download the image:
   https://github.com/Skarian/homelab/releases/download/usb/homelab-usb.iso
2. Write it to a USB drive of 4 GB or more with [balenaEtcher](https://etcher.balena.io).
   This erases the drive.

## Add a server

1. Connect the new machine to your network with a cable, start it from the
   homelab USB and answer the questions on its screen. It asks for an 8-digit code, which is in 1Password:
   - Vault: `<domain>`
   - Item: `USB Installer Enrollment`
   - Field: `one-time password`
2. When the server shows up in Tailscale, run `homelab enroll`. It opens a pull
   request that adds the server.
3. Merge the pull request, then run `homelab deploy`.

## Add a disk to a server

1. Turn off the server, put the disk in and turn the server on again.
2. Run `homelab deploy <server>` and answer `y` when it asks about the new disk.

To use every new disk without being asked, run
`homelab deploy <server> --use-new-disks`.

If it doesn't ask, the disk isn't empty. Open https://<server>:8006, select the
server, then **Disks**, then the disk, and choose **Wipe Disk**. This erases the
disk. Then deploy again.

## Change how servers are set up

`server.yml` is an Ansible playbook that sets up every server. To change
something on all of them, edit it, merge the change and run `homelab deploy`.

To set up something on one server only, put a playbook in
`servers/<server>/server.yml`:

```
- hosts: localhost
  tasks:
    - name: Install htop
      ansible.builtin.apt:
        name: htop
```

To get improvements from the homelab repo, compare your `server.yml` with the
[newest one](https://github.com/Skarian/homelab/blob/main/cli/new-repo/server.yml)
and copy over what you want. Keep your own time zone.

## Update a server

Debian's security fixes install by themselves every day, on servers and VMs,
without a restart. This installs everything else, such as new versions of
Proxmox and its kernel. About once a year is enough.

```
homelab update <server>
```

It backs up every VM that has nightly backups, installs the updates, restarts
the server and checks that its VMs are on again. The backup VM is updated with
the server it's on. Apps in your other VMs are not updated.

## Have an agent check issues

When something goes wrong, such as a failed backup, a full disk or a server
that is off, an issue opens in your config repo.

1. On a computer outside your homelab, connect Tailscale, sign in to GitHub with
   `gh auth login` and clone your config repo.
2. Schedule an agent, such as Claude Code or Codex, to run this every day in
   your config repo's folder:

   ```
   Follow https://github.com/Skarian/homelab/blob/main/GUIDES.md#check-open-issues
   ```

To also get an email for each issue, turn on "Your own updates" under
"Customize email updates" in GitHub's notification settings.

## Check open issues

Homelab issues are titled `<server>: <problem>`.

1. List the open issues with `gh issue list`.
2. If an issue already has a comment with the cause, go to step 5.
3. Find the cause. You can look at a server with `ssh root@<server>`, but don't
   change anything on it.
4. Comment with the cause and the fix. If the fix is a change to the config
   repo, open a pull request.
5. Close the issue if the problem is gone.

If a server can't be reached, say so in the issue.

## If something is wrong after an update

The server keeps its previous kernel until an update passes every check. To go
back to that kernel:

1. Restart the server with `ssh root@<server> reboot`. If you can't connect, hold
   its power button until it turns off, then turn it on again.
2. If it still doesn't start, connect a keyboard and monitor and restart it
   again. In the startup menu, choose **Advanced options for Proxmox VE
   GNU/Linux**, then the kernel with the second-highest version.

If the server is on but you can't connect, follow "If Tailscale is down".

If only a VM is off, turn it on at https://<server>:8006.

When everything works, run `homelab update <server>` again. It installs anything
that is missing and tries the new kernel once more.

## Reinstall a server

This erases the server, including its VMs and every disk that stores them. VMs
with backups can be restored afterwards.

1. Remove the old server from Tailscale:
   https://login.tailscale.com/admin/machines
2. Start the machine from the homelab USB and type the same name as before.
3. Follow "Change a server's root password".
4. Run `homelab deploy <server>`. This creates its VMs again, empty.
5. Run `homelab restore <vm>` for each VM you want back.

## Change a server's root password

This makes a new password, sets it on the server and saves it in 1Password:

```
op item edit "Server Root Passwords" --vault <domain> "<server>[password]=$(ssh root@<server> 'p=$(openssl rand -hex 24) && echo root:$p | chpasswd && echo $p')"
```

## If Tailscale is down

Connect your computer to the same home network as the server and add `.local` to
the server's name:

```
ssh root@<server>.local
```

Proxmox's web page is at `https://<server>.local:8006`. Your browser warns about
its certificate, which is expected.

Both ask for the server's password. Sign in as `root` with the password from
1Password:

- Vault: `<domain>`
- Item: `Server Root Passwords`
- Field: `<server>`

If the name doesn't work, use the server's address from your router's list of
connected devices. You can also sign in with a keyboard and monitor.

## Back up a VM every night

1. Add this line to the VM's `.tf` file, below `name`:

   ```
   pool_id = "backup"
   ```
2. Merge the change, then run `homelab deploy <server>`.

Backups start at 03:00 on every server. To change that, edit `start_time` in
`backup-schedule.yml`, merge and run `homelab deploy`.

To see your backups, open https://backup:8007.

## Back up a VM now

```
homelab backup <vm>
```

The VM doesn't need nightly backups for this.

## Restore a VM

This replaces everything on the VM with a backup you choose:

```
homelab restore <vm>
```

To restore a deleted VM, put its files back, merge and run
`homelab deploy <server>` first. This creates an empty VM to restore to.

## Move a VM to another server

1. Turn the VM off and back it up:

   ```
   homelab backup <vm> --shut-down
   ```
2. Move the VM's files from `servers/<old-server>/` to `servers/<new-server>/`
   and merge the change.
3. Run `homelab deploy`. This deletes the VM from the old server and creates an
   empty one on the new server.
4. Run `homelab restore <vm>` and choose the newest backup.

## Move the backup VM to another server

Your backups stay in Google Drive, so nothing is lost.

1. Move `backup.tf` and `backup.yml` from `servers/<old-server>/` to
   `servers/<new-server>/`.
2. Merge the change, then run `homelab deploy`.

## Change how long backups are kept

Each VM keeps one backup a day for 7 days, one a week for 4 weeks and one a
month for 6 months. Older ones are deleted.

1. In `servers/<server>/backup.yml`, change these numbers:

   ```
   keep_daily: 7
   keep_weekly: 4
   keep_monthly: 6
   ```
2. Merge the change, then run `homelab deploy <server>`.

With lower numbers, the extra backups are deleted the next night.
