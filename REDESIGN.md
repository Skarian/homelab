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
AGENTS.md              short guides, such as how to back up and restore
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

### The `homelab` command

It has two commands. Both only run other tools, print each command before running it, and keep no settings or progress of their own. Anything that is a single command in another tool stays a guide.

`homelab add-server <name>` prepares a newly installed server:

1. Waits for it to appear on Tailscale
2. Makes its root password and saves it in 1Password
3. Creates its folder in `servers/`
4. Opens the pull request

`homelab deploy <name>` applies the merged changes to one server:

1. Gets the latest `main`
2. Runs OpenTofu, which creates, changes or deletes VMs
3. Sends the lab repo to the server with `git push`
4. Runs Ansible on the server, which sets up the server and then its VMs. It reaches the VMs through Proxmox, so they need no SSH key or network address.

### Servers

- Every server is reached over Tailscale SSH.
- One public USB image installs every server. You type your domain, a 6-digit code and a name for the server, check the selected disk, and type `erase`.
- The selected disk is the smallest internal one.
- A server does not have to be listed anywhere before it is installed.
- The 6-digit code is checked by a small Cloudflare Worker, which also lets the server join Tailscale.
- Each server has its own root password. They are all in one 1Password item, with one field per server.

### Backups

- Proxmox runs them every night. They are encrypted, then stored in Google Drive.
- A restore puts a backup over an existing VM. Moving a VM to another server is a deploy there, followed by a restore.

### OpenTofu's record of what exists

- Encrypted and stored in Cloudflare R2, with the key in 1Password.
- One record per server, and one for what they share.

## To decide

1. What to trim from the Worker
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
