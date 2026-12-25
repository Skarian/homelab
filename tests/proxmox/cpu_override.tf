resource "proxmox_virtual_environment_vm" "debian" {
  cpu {
    cores = each.value.cores
    type  = "x86-64-v2-AES"
  }
}
