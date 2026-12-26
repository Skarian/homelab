variable "node_name" {
  type    = string
  default = "pve1"
}
variable "template_vm_id" {
  type    = number
  default = 9001
}
variable "vm_datastore_id" {
  type    = string
  default = "local-lvm"
}
variable "bridge" {
  type    = string
  default = "vmbr0"
}
