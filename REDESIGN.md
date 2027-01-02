# Redesign

The homelab is being rebuilt to do the same job with about a third of the code.
This file tracks what is decided and what is left. It is deleted when the
redesign is finished. Nothing below is built yet.

## Rules

- Use what OpenTofu, Ansible, Proxmox and Cloudflare already do. Write our own code only when none of them can.
- A merged pull request is the approval to deploy, for people and for agents.
- Keys are stored in 1Password and nowhere else.
- VMs can be replaced at any time. A VM that matters has backups turned on.
- This repo holds what is the same for everyone. A separate lab repo, which can be private, holds one person's servers and VMs.

## Decided

### The lab repo

```
AGENTS.md              how to deploy, back up and restore
keys.env               where each key is in 1Password
servers/
  proxmox-1/           one folder per Proxmox server
    server.tf          the server's settings
    server.yml         what Ansible sets up on the server
    media.tf           one file per VM
    media.yml          what Ansible sets up inside that VM, optional
```

### VMs

- A VM is written with the Proxmox provider's own OpenTofu resource, so every Proxmox option is available.
- Proxmox VM numbers are picked at random by the provider.
- `pool_id = "backup"` turns on nightly backups. Without it, the VM is not backed up.
- PCIe and USB devices use the provider's own device settings.

### Deploy

Three commands, run from the lab repo on your own computer. This example deploys `proxmox-1`:

```
op run --env-file=keys.env -- tofu -chdir=servers/proxmox-1 apply
git push ssh://root@proxmox-1/srv/lab main
ssh root@proxmox-1 ansible-playbook /srv/lab/servers/proxmox-1/server.yml
```

1. OpenTofu creates, changes or deletes VMs.
2. The lab repo is copied to the server.
3. Ansible sets up the server, then its VMs. It reaches the VMs through Proxmox, so they need no SSH key or network address.

There is no `homelab` command. Other jobs are short guides in the lab repo's `AGENTS.md`.

### Servers

- Every server is reached over Tailscale SSH.
- The USB installer and its Cloudflare Worker stay: one public image for every server, a 6-digit code, the smallest disk, and a confirmation before anything is erased.
- The installer screen gets a cleaner design, and the image uses a current Proxmox version.

### Backups

- Proxmox runs them every night. They are encrypted, then stored in Google Drive.
- A restore puts a backup over an existing VM. Moving a VM to another server is a deploy there, followed by a restore.

### OpenTofu's record of what exists

- Encrypted and stored in Cloudflare R2, with the key in 1Password.
- One record per server, and one for what they share.

## To decide

1. What to trim from the USB installer and the Worker
2. The backup server, and where its encryption key lives
3. Monitoring and alerts
4. First-time setup of accounts and keys
5. Dashboards and sign-in
6. Public websites
7. Server updates

## Not tested yet

1. Copying the lab repo to a real server with `git push`
2. Ansible setting up a VM through Proxmox
3. OpenTofu accepting a VM after a restore
4. OpenTofu's encrypted record in Cloudflare R2
