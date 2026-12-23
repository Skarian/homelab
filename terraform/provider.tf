variable "pve_endpoint" {
  type        = string
  description = "e.g. https://pve1.skaria.cloud:8006/; the name must match the node certificate"
}

variable "pve_api_token" {
  type        = string
  sensitive   = true
  description = "Per-run token from proxmox/api-token.sh"
}

provider "proxmox" {
  endpoint  = var.pve_endpoint
  api_token = var.pve_api_token
}
