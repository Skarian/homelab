variable "owner_key" {
  type = string
}

resource "proxmox_virtual_environment_vm" "workload" {
  for_each  = local.workloads
  name      = each.key
  node_name = var.node_name
  started   = true
  on_boot   = true

  clone {
    node_name = var.node_name
    vm_id     = var.template_vm_id
  }

  agent {
    enabled = true
  }

  cpu {
    cores = 1
    type  = "host"
  }

  memory {
    dedicated = 1024
  }

  disk {
    interface    = "scsi0"
    datastore_id = var.vm_datastore_id
    size         = 20
  }

  network_device {
    bridge = var.bridge
    model  = "virtio"
  }

  serial_device {
    device = "socket"
  }

  vga {
    type = "serial0"
  }

  initialization {
    datastore_id = var.vm_datastore_id
    ip_config {
      ipv4 {
        address = "dhcp"
      }
    }
    user_account {
      username = "debian"
      keys     = [var.owner_key]
    }
  }
}

output "workload_ids" {
  value = { for name, vm in proxmox_virtual_environment_vm.workload : name => vm.vm_id }
}
