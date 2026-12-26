variable "node_name" {
  type    = string
  default = "pve1"
}
variable "template_vm_id" {
  type    = number
  default = 9001
}
variable "guests" {
  type = map(object({
    alias      = optional(string)
    cores      = optional(number, 2)
    memory_mb  = optional(number, 2048)
    os_disk_gb = optional(number, 20)
    datastore  = optional(string)
    data_disk = optional(object({
      datastore = string
      size_gb   = number
    }))
    app = optional(string)
  }))
  default = {}
  validation {
    condition     = alltrue([for vm in var.guests : vm.os_disk_gb >= 20 && floor(vm.os_disk_gb) == vm.os_disk_gb])
    error_message = "OS disks require at least 20 whole GiB."
  }
  validation {
    condition = alltrue([for key, vm in var.guests : vm.data_disk == null ? true : (
      key != "probe" && try(trimspace(vm.data_disk.datastore) != "" &&
      vm.data_disk.size_gb >= 1 && floor(vm.data_disk.size_gb) == vm.data_disk.size_gb, false)
    )])
    error_message = "A separate /srv disk requires a datastore and positive whole GiB on a non-probe VM."
  }
  validation {
    condition = alltrue([for key, vm in var.guests : vm.alias == null ? true : (
      can(regex("^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", vm.alias)) && !contains(keys(var.guests), vm.alias)
    )]) && length(distinct([for key, vm in var.guests : coalesce(vm.alias, key)])) == length(var.guests)
    error_message = "VM aliases must be unique lowercase DNS labels distinct from guest IDs."
  }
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
  name        = coalesce(each.value.alias, each.key)
  description = "Managed by Terraform"
  tags        = ["terraform", "debian", "guest-${each.key}"]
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

  serial_device {
    device = "socket"
  }

  vga {
    type = "serial0"
  }

  disk {
    datastore_id = coalesce(each.value.datastore, var.vm_datastore_id)
    interface    = "scsi0"
    size         = each.value.os_disk_gb
    discard      = "on"
  }

  dynamic "disk" {
    for_each = each.value.data_disk[*]
    content {
      datastore_id = disk.value.datastore
      interface    = "virtio1"
      serial       = "homelab-data"
      size         = disk.value.size_gb
    }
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

    user_account {
      username = "debian"
    }
  }
}

output "guests" {
  precondition {
    condition     = alltrue([for vm in proxmox_virtual_environment_vm.debian : anytrue([for ip in flatten(vm.ipv4_addresses) : ip != "127.0.0.1"])])
    error_message = "Guest agent did not report an IPv4 address. Check boot, DHCP and qemu-guest-agent before retrying."
  }
  value = { for name, vm in proxmox_virtual_environment_vm.debian : name => {
    id           = vm.vm_id
    name         = vm.name
    app          = var.guests[name].app
    data_disk_gb = try(var.guests[name].data_disk.size_gb, 0)
    ip           = try([for ip in flatten(vm.ipv4_addresses) : ip if ip != "127.0.0.1"][0], null)
  } }
}
