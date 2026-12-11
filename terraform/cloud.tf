# HCP Terraform stores state and locks; the workspace uses Local execution, so
# Terraform runs where deploy.sh runs. Organization: TF_CLOUD_ORGANIZATION.
terraform {
  cloud {
    workspaces {
      name = "homelab"
    }
  }
}
