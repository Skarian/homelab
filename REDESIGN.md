# Redesign

The homelab is being rebuilt to do the same job with about a third of the code.
This file tracks what is decided and what is left. It is deleted when the
redesign is finished. The old code is on `main` until then. The `homelab` command, the Worker and the USB installer are written. None of them has been used with a real server.

## Rules

- Use what OpenTofu, Ansible, Proxmox and Cloudflare already do. Write our own code only when none of them can.
- A merged pull request is the approval to deploy, for people and for agents.
- Keys are stored in 1Password and nowhere else.
- VMs can be replaced at any time. A VM that matters has backups turned on.
- This repo holds what is the same for everyone. A separate, private lab repo holds one person's servers and VMs.

## Decided

### The lab repo

```
AGENTS.md              a link to the guides in this repo
domain                 the homelab's domain, which also names its 1Password vault
server.yml             what Ansible sets up on every server
check-server.py        finds problems on every server, with its limits at the top
backup-schedule.yml    when every server backs up its VMs
servers/
  proxmox-1/           one folder per Proxmox server
    server.tf          the server's settings
    server.yml         extra setup for this server only, optional
    media.tf           one file per VM
    media.yml          what Ansible sets up inside that VM, optional
```

### VMs

- A VM is written with the Proxmox provider's own OpenTofu resource, so every Proxmox option is available.
- Proxmox VM numbers are picked at random by the provider.
- `pool_id = "backup"` turns on nightly backups. Without it, the VM is not backed up.
- PCIe and USB devices use the provider's own device settings.

### The `homelab` command

`homelab setup` prepares the accounts, once, before the first server. It asks before each step, and running it again skips finished steps. It:

1. Signs in to Cloudflare and asks which domain to use
2. Creates a 1Password vault named after the domain, and private Cloudflare storage for OpenTofu's record
3. Changes the Tailscale rules: you can sign in to servers as root, and servers and other tagged devices can't connect to your personal devices, and servers can reach the backup VM. Other rules and comments are kept. The Tailscale token you paste is deleted afterwards
4. Connects Google Drive for backups
5. Creates the private lab repo, and asks for a GitHub token that can only open issues there
6. Publishes the Worker at `enroll.<domain>`

The other commands run git, OpenTofu, Ansible and a few other tools, show those tools' own output, and stop at the first one that fails.

`homelab enroll` adds newly installed servers. It finds every machine on Tailscale with the tag `server` that has no folder in `servers/`. For each one it:

1. Makes a root password, a backup login and a backup encryption key, and saves them in 1Password. A server that had a login and key before keeps them
2. Opens a pull request that adds the server's folder. The first server's folder includes the backup VM

`homelab deploy` applies the merged changes to every server, or to one with `homelab deploy <server>`. It:

1. Sends the lab repo to each server with `git push` and runs Ansible there, which sets up the server. When it finds a new blank disk, it asks whether to add it to the server's VM storage. `--use-new-disks` answers in advance, so agents can use it too
2. Stops if a server's VMs need more memory or disk space than it has, or more than 2 cores for each CPU thread. 2 GB of memory is kept for Proxmox
3. Runs OpenTofu for each server, which creates, changes or deletes VMs
4. Sets up what is inside the VMs with Ansible, through Proxmox's guest agent, so they need no SSH key or network address
5. Sets up the backup VM, then connects each server to it and schedules its backups

### Servers

- Every server is reached over Tailscale SSH. If Tailscale is down, `proxmox-1.local` works on the home network, with the root password.
- One public USB image installs every server. A GitHub Action builds it from the newest Proxmox installer. It asks for your domain, an 8-digit code and a name for the server, then you choose a disk and type `erase`.
- The smallest internal disk is the default.
- All disks that store VMs form one storage, Proxmox's `local-lvm`. Installing on one of them erases all of them.
- New VMs install the guest agent at their first start, because Debian's image doesn't include it.
- At its first start, the server joins Tailscale and installs Ansible and Git. Its other settings are in the lab repo's `server.yml`, one file for every server. A server's own folder can have a second `server.yml` with extras, which runs after it.
- Improvements to these files in this repo reach a lab through a pull request in its lab repo.
- A server does not have to be listed anywhere before it is installed.
- A small Cloudflare Worker checks the code and answers with a one-time Tailscale key. It allows 5 tries a minute.
- Each server has its own root password, in the 1Password item `Server Root Passwords`. The code is in the item `USB Installer Enrollment`.

### Updates

- Debian's security fixes install by themselves every day, on servers and VMs, without a restart.
- `homelab update <server>` installs everything else, about once a year: Proxmox, its kernel, Tailscale and, on the server that has it, the backup VM. It backs up the VMs with nightly backups, installs the updates, restarts the server and checks that the new kernel runs and every VM that was on is on again. It asks once before it starts, and `--yes` answers in advance.
- The installation continues if the connection to the server is lost. The previous kernel stays the default until every check passes.
- The repos decide how servers are set up, and the versions of rclone and the OpenTofu provider. A server keeps the Ansible version it was installed with. The versions of Proxmox, Debian and Tailscale are the newest ones on the day of the update.
- Apps in VMs are not updated.
- Moving to Proxmox 10 is not covered. That is decided when it is out.

### Backups

- Proxmox runs them every night. They are encrypted, then stored in Google Drive.
- One backup VM serves every server. It runs Proxmox Backup Server, and rclone connects that to Google Drive. Nothing on it is irreplaceable, so it can be deleted or moved to another server.
- Each server has its own encryption key, on that server and in the 1Password item `Backup Encryption Keys`. Without it, that server's backups can't be restored.
- Each server has its own login, in `Backup Logins`, which only reaches that server's backups.
- Servers reach the backup VM over Tailscale, where it is called `backup`. A new backup VM takes the place of the old one there.
- One `backup-schedule.yml` for the whole lab connects each server to the backup VM and sets when backups start.
- `backup.yml` sets how long backups are kept: 7 daily, 4 weekly and 6 monthly ones at first.
- `homelab backup <vm>` makes a backup now. `homelab restore <vm>` lists a VM's backups by its name, from every server, and puts the chosen one over the VM. Without a keyboard, such as for an agent, it prints the list and the command for each backup.
- Backups are found by VM name, so each name is used once in the whole lab.
- Moving a VM to another server is a backup, a deploy and a restore.

### Monitoring

- Every 5 minutes, each server runs the lab repo's `check-server.py` and reports to the Worker. A problem is reported once it has lasted 10 minutes.
- It finds failing disks, full storage, full disks inside VMs, an hour of high CPU use or low memory, VMs that are off or not responding, missing backups and backups that can't be read.
- The Worker opens one issue in the lab repo for each problem, titled `<server>: <problem>`. It also opens one when a server hasn't reported for 15 minutes.
- The Worker never closes issues. An agent outside the homelab follows the guide every day, finds causes, opens pull requests and closes what is solved. It changes nothing on servers.
- The lab repo must be private, because of these issues. `homelab deploy` stops if it is public.
- The GitHub token and the key that servers report with are in the 1Password item `Problem Reports`.
- Not covered: temperature, CPU and memory inside VMs, and whether each app works.

### OpenTofu's record of what exists

- Encrypted and stored in Cloudflare R2, with the key in 1Password.
- One record per server, and one for what they share.

## To decide

1. Dashboards and sign-in
2. Public websites
3. HTTPS for everything, perhaps with Cloudflare's certificates in place of Let's Encrypt

## Not tested yet

1. Copying the lab repo to a real server with `git push`
2. Ansible setting up a VM through Proxmox, including the backup VM
3. `homelab backup` and `homelab restore`, and OpenTofu accepting a VM after a restore
4. OpenTofu's encrypted record in Cloudflare R2
5. `homelab setup` with real accounts. It has only run with stand-ins
6. 1Password showing 8-digit codes
7. Building the USB image, starting a machine from it and the server's first start
8. The starter `server.yml`, including adding disks and installing the guest agent
9. The guides in `GUIDES.md`.
10. `homelab update`, including going back to the previous kernel
11. `check-server.py` on a real server, and the Worker opening issues on GitHub
