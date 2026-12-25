# Select each platform VM's physical host explicitly. Null leaves it unplaced.
# Keep the same key and VM ID when rebuilding on another standalone host.
locals {
  platform = {
    management = { node = null, id = 9101, cores = 1, memory = 2048, size = 24, store = var.vm_datastore_id }
    backup     = { node = null, id = 9102, cores = 2, memory = 4096, size = 32, store = var.vm_datastore_id }
  }
}

resource "proxmox_virtual_environment_vm" "platform" {
  for_each   = { for role, vm in local.platform : role => vm if vm.node == var.node_name }
  node_name  = var.node_name
  name       = each.key
  vm_id      = each.value.id
  tags       = ["homelab-platform", "guest-${each.key}", "terraform"]
  started    = true
  on_boot    = true
  boot_order = ["scsi0"]

  lifecycle {
    ignore_changes = [started]
    precondition {
      condition     = !contains(keys(var.guests), each.key)
      error_message = "Keep platform names separate from workload VMs."
    }
  }

  clone {
    vm_id        = 9003
    datastore_id = each.value.store
  }

  agent {
    enabled = true
  }

  operating_system {
    type = "l26"
  }

  cpu {
    cores = each.value.cores
    type  = "host"
  }

  memory {
    dedicated = each.value.memory
  }

  disk {
    interface    = "scsi0"
    datastore_id = each.value.store
    size         = each.value.size
    discard      = "on"
  }

  # PBS uses a bounded, persistent filesystem for its S3 cache.
  dynamic "disk" {
    for_each = each.key == "backup" ? [64] : []
    content {
      interface    = "virtio1"
      datastore_id = each.value.store
      size         = disk.value
      serial       = "homelab-cache"
      discard      = "on"
    }
  }

  network_device {
    bridge = var.bridge
    model  = "virtio"
  }

  serial_device {
    device = "socket"
  }

  vga {
    type = "std"
  }

  initialization {
    datastore_id = each.value.store
    ip_config {
      ipv4 {
        address = "dhcp"
      }
    }
  }
}

output "platform" {
  value = { for name, vm in proxmox_virtual_environment_vm.platform : name => vm.vm_id }
}
