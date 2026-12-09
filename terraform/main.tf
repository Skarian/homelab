variable "node_name" {
  type    = string
  default = "pve1"
}
variable "template_vm_id" {
  type    = number
  default = 9001 # proxmox/prepare-template.sh
}
variable "vm_name" {
  type    = string
  default = "probe"
}
variable "vm_datastore_id" {
  type    = string
  default = "local-lvm"
}
variable "bridge" {
  type    = string
  default = "vmbr0"
}

resource "proxmox_virtual_environment_vm" "debian" {
  node_name   = var.node_name
  name        = var.vm_name
  description = "Managed by Terraform"
  tags        = ["terraform", "debian"]
  started     = true
  on_boot     = true

  agent {
    enabled = true
  }

  clone {
    node_name = var.node_name
    vm_id     = var.template_vm_id
  }

  operating_system {
    type = "l26"
  }

  cpu {
    cores = 2
    type  = "host"
  }

  memory {
    dedicated = 2048
  }

  # Helps avoid Debian 12 cloud-image weirdness; provider explicitly calls this out.
  serial_device {
    device = "socket"
  }

  vga {
    type = "serial0"
  }

  disk {
    datastore_id = var.vm_datastore_id
    interface    = "scsi0"
    size         = 20
    discard      = "on"
  }

  network_device {
    bridge  = var.bridge
    model   = "virtio"
    enabled = true
  }

  initialization {
    datastore_id = var.vm_datastore_id

    ip_config {
      ipv4 {
        address = "dhcp"
      }
    }

    # Deployments add an expiring per-run SSH key through the guest agent.
    user_account {
      username = "debian"
    }
  }
}

output "guest" {
  value = {
    id   = proxmox_virtual_environment_vm.debian.vm_id
    name = var.vm_name
    ip   = [for ip in flatten(proxmox_virtual_environment_vm.debian.ipv4_addresses) : ip if ip != "127.0.0.1"][0]
  }
}
