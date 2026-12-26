# First login to a workload VM

For a new VM, put a native VM resource in `terraform/hosts/<node>.tf`.
Use the file for the node where the VM should run. Check its free capacity
first. The login belongs to the guest and works independently of Actions.

| Template | Image | First SSH account |
| --- | --- | --- |
| 9001 | [Debian 12](debian/template.yml) | `debian` |
| 9002 | [Ubuntu 24.04](ubuntu/template.yml) | `ubuntu` |
| 9003 | [Debian 13](trixie/template.yml) | Used for platform appliances |

## Add a Debian or Ubuntu VM

This example creates one Debian VM on the host's default guest store. Use
`vm_id = 9002` in the clone block for Ubuntu. Replace the placeholder with
the public part of an owner key. Leave off the key comment if it identifies you.
Anyone who can read the repository can read the public key. Keep the private
key, passwords, join keys and application credentials out of Git and Terraform.

```hcl
resource "proxmox_virtual_environment_vm" "experiments" {
  name      = "experiments"
  node_name = var.node_name
  tags      = ["guest-experiments", "terraform"]
  started   = true
  on_boot   = true

  lifecycle {
    ignore_changes = [started]
  }

  clone {
    vm_id        = 9001
    datastore_id = var.vm_datastore_id
  }
  cpu {
    cores = 1
    type  = "x86-64-v2-AES"
  }
  memory {
    dedicated = 1024
  }
  operating_system {
    type = "l26"
  }
  agent {
    enabled = true
  }
  disk {
    interface    = "scsi0"
    datastore_id = var.vm_datastore_id
    size         = 20
    discard      = "on"
  }
  serial_device {
    device = "socket"
  }
  vga {
    type = "serial0"
  }
  network_device {
    bridge = var.bridge
    model  = "virtio"
  }
  initialization {
    datastore_id = var.vm_datastore_id
    ip_config {
      ipv4 {
        address = "dhcp"
      }
    }
    user_account {
      keys = ["ssh-ed25519 REPLACE_WITH_OWNER_PUBLIC_KEY"]
    }
  }
}
```

Use `"homelab"` for the three datastore references to use the enrolled
thin pool once it exists. The guest still sees a single system disk.
Keep the `guest-<name>` tag for address discovery. Leave the username
unset on new Ubuntu clones. Proxmox then uses the image's default account
and avoids a deprecated cloud-init setting. Existing VMs keep their own
account settings. Manage later key changes inside the guest.

Open a PR and review the plan and capacity checks. Only the intended VM
should be created. Merge after review. The first deployment on a host
prepares a requested pinned template and installs the QEMU guest agent.
A pin change alone leaves existing templates and guests in place.

## Verify the first connection

From a trusted session on the Proxmox host, look up the VM ID and IP. Check
the ID against the plan and verify that cloud-init finished successfully.
Read the guest SSH host key through the agent before trusting the network.

```bash
homelab-ip experiments --with-id
qm guest exec <vmid> --timeout 0 -- cloud-init status --wait --long
qm guest exec <vmid> -- ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

From the owner device, connect with `ssh debian@<guest-ip>` or
`ssh ubuntu@<guest-ip>`. Compare the ED25519 fingerprint before accepting.
If only the host is reachable, use an authorized SSH jump host, for example
`ssh -J <verified-host> ubuntu@<guest-ip>`. A read-only PVE token does
not grant shell access. Check `id -un` and `sudo -n true`.

For direct private access, join Tailscale inside that guest after first boot
with its own identity. Keep OpenSSH for key authentication. An owner can use
`sudo tailscale up --ssh=false --accept-routes=false` on a newly installed
client and authorize the device. Allow TCP 22 from the intended devices in
the tailnet policy. Check the same SSH host key over the private address.
Use a separate guest account and key for an agent that needs less authority.
A second key on the owner account has the same privileges as the owner.

## Custom operating systems

For an OS without a supported cloud image, use the native Terraform CD-ROM
and boot settings with a verified ISO already present on the host. Use the
Proxmox VM console for the interactive installer. Create the owner account,
install the SSH server and QEMU guest agent where supported, and record the
host key fingerprint in the console. Set disk boot and detach the ISO after
installation. Check an independent login and an isolated whole-VM restore
before entrusting data to a custom image. Only the pinned Linux paths above
have automated install coverage.

Keep machine IDs, SSH host keys and Tailscale state out of reusable images.
An isolated restore intentionally retains the original guest identity.
Fence the original before giving a restored copy network access.
