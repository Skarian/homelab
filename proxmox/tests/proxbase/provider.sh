#!/usr/bin/env bash
set -euo pipefail
source "${PVE_ENV:?Proxbase environment export is required}"
export SSL_CERT_FILE="$PROXBASE_CA_CERT"
export PROXMOX_VE_INSECURE=false

proxbase ssh trial pve1 -- pvesm set local --content images,iso,vztmpl,backup,snippets

# State and downloaded providers stay outside the checkout and are never uploaded.
workdir=$(mktemp -d "${RUNNER_TEMP:?}/homelab-terraform.XXXXXX")
cp proxmox/tests/proxbase/main.tf "$workdir/"
cp terraform/.terraform.lock.hcl "$workdir/"
cd "$workdir"
terraform init -no-color -lockfile=readonly
terraform validate -no-color
terraform apply -auto-approve -no-color
terraform plan -detailed-exitcode -no-color

export TF_VAR_memory_mb=768
terraform apply -auto-approve -no-color
terraform apply -refresh-only -auto-approve -no-color
terraform plan -detailed-exitcode -no-color
curl -fsS --cacert "$PROXBASE_CA_CERT" \
  -H "Authorization: PVEAPIToken=$PROXMOX_VE_API_TOKEN" \
  "${PROXMOX_VE_ENDPOINT}api2/json/nodes/pve1/qemu/400/config" |
  jq -e '.data.memory | tonumber == 768'

terraform destroy -auto-approve -no-color
test -z "$(terraform state list)"
curl -fsS --cacert "$PROXBASE_CA_CERT" \
  -H "Authorization: PVEAPIToken=$PROXMOX_VE_API_TOKEN" \
  "${PROXMOX_VE_ENDPOINT}api2/json/nodes/pve1/qemu" |
  jq -e '[.data[] | select(.vmid == 400)] | length == 0'
echo 'Real bpg provider create, update, refresh, no-change plans, and destroy: **passed**.' >> "$GITHUB_STEP_SUMMARY"
