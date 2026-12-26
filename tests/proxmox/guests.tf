variable "owner_key" {
  type = string
}

moved {
  from = proxmox_virtual_environment_vm.debian["delphi"]
  to   = proxmox_virtual_environment_vm.workload["delphi"]
}

resource "proxmox_virtual_environment_vm" "workload" {
  for_each    = local.workloads
  name        = each.key
  node_name   = var.node_name
  description = "Managed by Terraform"
  tags        = ["terraform", each.key == "ubuntu" ? "ubuntu" : "debian", "guest-${each.key}"]
  started     = true
  on_boot     = true

  lifecycle {
    ignore_changes = [started]
  }

  clone {
    node_name = each.key == "ubuntu" ? null : var.node_name
    vm_id     = var.template_vm_id
  }

  agent {
    enabled = true
  }

  operating_system {
    type = "l26"
  }

  cpu {
    cores = 1
    type  = "x86-64-v2-AES"
  }

  memory {
    dedicated = 1024
  }

  disk {
    interface    = "scsi0"
    datastore_id = var.vm_datastore_id
    size         = 20
    discard      = "on"
  }

  network_device {
    bridge  = var.bridge
    model   = "virtio"
    enabled = true
  }

  dynamic "network_device" {
    for_each = each.key == "experiments" ? [1] : []
    content {
      bridge       = var.bridge
      model        = "virtio"
      disconnected = true
    }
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
    user_data_file_id = each.key == "ubuntu" ? "local:snippets/ubuntu-owner.yaml" : null
    dynamic "user_account" {
      for_each = each.key == "ubuntu" ? [] : [each.key]
      content {
        username = "debian"
        keys     = each.key == "delphi" ? null : [var.owner_key]
      }
    }
  }
}

output "workload_ids" {
  value = { for name, vm in proxmox_virtual_environment_vm.workload : name => vm.vm_id }
}
