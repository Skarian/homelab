variable "node_name" {
  type    = string
  default = "pve1"
}
variable "template_vm_id" {
  type    = number
  default = 9001 # proxmox/prepare-template.sh
}
variable "guests" {
  type = map(object({
    cores     = optional(number, 2)
    memory_mb = optional(number, 2048)
    datastore = optional(string)
    app       = optional(string)
  }))
  default = {}
  validation {
    condition     = alltrue([for name, vm in var.guests : (name == "probe") == (vm.app == "probe" || vm.app == "probe-stopped")])
    error_message = "Reserve the probe VM and backup repository for the probe application."
  }
  validation {
    condition = alltrue([for name, vm in var.guests :
      can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", name)) && (vm.app == null || can(regex("^[a-z][a-z0-9-]*$", vm.app)))
    ])
    error_message = "Use lowercase host and application names with optional digits and hyphens."
  }
}

moved {
  from = proxmox_virtual_environment_vm.debian
  to   = proxmox_virtual_environment_vm.debian["probe"]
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
  for_each    = var.guests
  node_name   = var.node_name
  name        = each.key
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
    cores = each.value.cores
    type  = "host"
  }

  memory {
    dedicated = each.value.memory_mb
  }

  # Helps avoid Debian 12 cloud-image weirdness; provider explicitly calls this out.
  serial_device {
    device = "socket"
  }

  vga {
    type = "serial0"
  }

  disk {
    datastore_id = coalesce(each.value.datastore, var.vm_datastore_id)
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
    datastore_id = coalesce(each.value.datastore, var.vm_datastore_id)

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

output "guests" {
  value = { for name, vm in proxmox_virtual_environment_vm.debian : name => {
    id  = vm.vm_id
    app = var.guests[name].app
    ip  = [for ip in flatten(vm.ipv4_addresses) : ip if ip != "127.0.0.1"][0]
  } }
}
