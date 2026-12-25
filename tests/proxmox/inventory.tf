data "proxmox_virtual_environment_node" "host" {
  node_name = "pve1"
}

data "proxmox_virtual_environment_datastores" "host" {
  node_name = "pve1"
}

data "proxmox_virtual_environment_vms" "host" {
  node_name = "pve1"
}

output "inventory" {
  value = {
    cpus   = data.proxmox_virtual_environment_node.host.cpu_count
    memory = data.proxmox_virtual_environment_node.host.memory_total
    stores = { for store in data.proxmox_virtual_environment_datastores.host.datastores : store.id => store.space_total }
    guests = { for vm in data.proxmox_virtual_environment_vms.host.vms : vm.vm_id => vm.status }
  }
}
