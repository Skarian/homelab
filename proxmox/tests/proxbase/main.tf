terraform {
  required_version = "= 1.14.0"
  required_providers {
    proxmox = {
      source  = "bpg/proxmox"
      version = "= 0.91.0"
    }
  }
}

# Endpoint and disposable token come from Proxbase's environment export.
# SSL_CERT_FILE trusts the generated lab CA, with TLS verification enabled.
provider "proxmox" {}

variable "memory_mb" {
  type    = number
  default = 512
}

resource "proxmox_virtual_environment_vm" "probe" {
  node_name       = "pve1"
  vm_id           = 400
  name            = "provider-probe"
  started         = false
  on_boot         = false
  stop_on_destroy = true

  cpu {
    cores = 1
  }
  memory {
    dedicated = var.memory_mb
  }
  disk {
    datastore_id = "local"
    interface    = "scsi0"
    size         = 1
    file_format  = "qcow2"
  }
}
