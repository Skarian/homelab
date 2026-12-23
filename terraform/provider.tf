variable "pve_endpoint" {
  type        = string
  description = "Proxmox HTTPS endpoint matching the node certificate"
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
