# Guides

Your config repo, such as `homelab-config`, defines your servers and VMs. Each
folder in `servers/` is one Proxmox server, and each `.tf` file in it, except
`server.tf`, is one VM.

Run every command here on your own computer, from your config repo's folder.
Your computer needs to be connected to Tailscale. Commands starting with `ssh`
run on the server they name.

The examples use the domain `example.com`, a server called `proxmox-1` and a VM
with number `48213`. Replace them with yours. To see a server's VMs and their
numbers:

```
ssh root@proxmox-1 qm list
```

## Make the USB

One USB installs all your servers.

1. Download the image:
   https://github.com/Skarian/homelab/releases/download/usb/homelab-usb.iso
2. Write it to a USB drive of 4 GB or more with [balenaEtcher](https://etcher.balena.io).
   This erases the drive.

## Add a server

1. Connect the new machine to your network with a cable, start it from the
   homelab USB and answer the questions on its screen. It asks for an 8-digit code, which is in 1Password:
   - Vault: `example.com`
   - Item: `USB Installer Enrollment`
   - Field: `one-time password`
2. When the server shows up in Tailscale, run `homelab enroll`. It opens a pull
   request that adds the server.
3. Merge the pull request, then run `homelab deploy`.

## Reinstall a server

This erases the server, including its VMs. VMs with backups can be restored
afterwards.

1. Remove the old server from Tailscale:
   https://login.tailscale.com/admin/machines
2. Start the machine from the homelab USB and type the same name as before.
3. Follow "Change a server's root password".
4. Run `homelab deploy proxmox-1`. This creates its VMs again, empty.
5. Follow "Restore a deleted VM" for each VM you want back.

## Change a server's root password

This makes a new password, sets it on the server and saves it in 1Password:

```
op item edit "Server Root Passwords" --vault example.com "proxmox-1[password]=$(ssh root@proxmox-1 'p=$(openssl rand -hex 24) && echo root:$p | chpasswd && echo $p')"
```

## If Tailscale is down

Connect your computer to the same home network as the server and add `.local` to
the server's name:

```
ssh root@proxmox-1.local
```

Proxmox's web page is at https://proxmox-1.local:8006. Your browser warns about
its certificate, which is expected.

Both ask for the server's password. Sign in as `root` with the password from
1Password:
- Vault: `example.com`
- Item: `Server Root Passwords`
- Field: `proxmox-1`

If the name doesn't work, use the server's address from your router's list of
connected devices. You can also sign in with a keyboard and monitor.

## Back up a VM now

VMs with `pool_id = "backup"` in their file are backed up every night. To make
an extra backup:

```
ssh root@proxmox-1 vzdump 48213 --storage backups
```

## Restore a VM

This replaces everything on the VM with the backup.

1. List the VM's backups and copy the name of the one you want:

   ```
   ssh root@proxmox-1 pvesm list backups --vmid 48213
   ```
2. Stop the VM:

   ```
   ssh root@proxmox-1 qm stop 48213
   ```
3. Restore it, using the name you copied:

   ```
   ssh root@proxmox-1 qmrestore backups:backup/vm/48213/2027-01-01T03:00:00Z 48213 --force --start
   ```

## Restore a deleted VM

1. Put the VM's `.tf` file back and deploy. This creates an empty VM with a new
   number.
2. Follow "Restore a VM", with two changes in step 3: use the new number after
   the backup name, and add `--allow-identity-mismatch` at the end.
