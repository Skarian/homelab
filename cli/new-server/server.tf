terraform {
  required_providers {
    proxmox = {
      source  = "bpg/proxmox"
      version = "0.127.0"
    }
  }

  backend "s3" {
    bucket       = "example-com-opentofu"
    key          = "${local.server}.tfstate"
    region       = "auto"
    use_lockfile = true

    skip_credentials_validation = true
    skip_metadata_api_check     = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_s3_checksum            = true
  }

  encryption {
    key_provider "pbkdf2" "record" {
      passphrase = var.record_password
    }

    method "aes_gcm" "record" {
      keys = key_provider.pbkdf2.record
    }

    state {
      method   = method.aes_gcm.record
      enforced = true
    }

    plan {
      method   = method.aes_gcm.record
      enforced = true
    }
  }
}

locals {
  server = basename(abspath(path.module))
}

variable "record_password" {
  type      = string
  sensitive = true
}

provider "proxmox" {
  endpoint      = "https://${local.server}:8006"
  username      = "root@pam"
  insecure      = true
  random_vm_ids = true
}

resource "proxmox_download_file" "debian_13" {
  node_name    = local.server
  datastore_id = "local"
  content_type = "import"
  file_name    = "debian-13.qcow2"
  overwrite    = false
  url          = "https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2"
}
