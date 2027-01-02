resource "proxmox_virtual_environment_vm" "backup" {
  node_name = local.server
  name      = "backup"

  cpu {
    type  = "host"
    cores = 2
  }

  memory {
    dedicated = 4096
  }

  disk {
    interface    = "scsi0"
    datastore_id = "local-lvm"
    import_from  = proxmox_download_file.debian_13.id
    size         = 32
  }

  disk {
    interface    = "virtio1"
    datastore_id = "local-lvm"
    size         = 64
    serial       = "cache"
  }

  network_device {
    bridge = "vmbr0"
  }

  initialization {
    datastore_id        = "local-lvm"
    vendor_data_file_id = "local:snippets/guest-agent.yml"

    ip_config {
      ipv4 {
        address = "dhcp"
      }
    }
  }

  agent {
    enabled = true
  }

  startup {
    order    = 1
    up_delay = 60
  }

  operating_system {
    type = "l26"
  }

  serial_device {}
}
