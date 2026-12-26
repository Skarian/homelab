# Only for the disposable installer rehearsal. The parent retains the private key.
variable "owner_key" {
  type = string
}

resource "proxmox_virtual_environment_vm" "delphi" {
  node_name = var.node_name
  name      = "delphi"
  vm_id     = 302
  tags      = ["guest-delphi", "terraform"]
  started   = true
  on_boot   = false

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
  agent {
    enabled = true
  }
  operating_system {
    type = "l26"
  }
  disk {
    datastore_id = var.vm_datastore_id
    interface    = "scsi0"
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
    bridge = "vmbr8"
    model  = "virtio"
  }
  initialization {
    datastore_id = var.vm_datastore_id
    ip_config {
      ipv4 {
        address = "192.0.2.11/24"
      }
    }
    user_account {
      username = "debian"
      keys     = [var.owner_key]
    }
  }
}
