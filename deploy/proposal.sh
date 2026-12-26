#!/usr/bin/env bash
# Plan in a PR job with no backend, host access, deployment secrets or writable token.
set -euo pipefail
umask 077
manifest=$1 base=$2 head=$3
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export TF_VAR_pve_endpoint=https://127.0.0.1:1 TF_VAR_pve_api_token='proposal@pve!none=unavailable'
export TF_IN_AUTOMATION=true TF_INPUT=false
mkdir "$work/plugins"
export TF_PLUGIN_CACHE_DIR=$work/plugins
git diff --no-renames --name-only "$base" HEAD -- terraform hosts.json > "$work/changes"
jq -se -f config/validate-hosts.jq "$manifest" >/dev/null
for name in $(jq -r 'keys[]' "$manifest"); do
  target=terraform/hosts/$name.tf
  # Changing a shared module or the inventory requires checking every declared VM.
  if ! grep -Evq '^terraform/hosts/[^/]+\.tf$' "$work/changes" &&
     ! grep -Fxq "$target" "$work/changes"; then continue; fi
  root=$work/$name
  mkdir "$root"
  cp terraform/*.tf terraform/.terraform.lock.hcl "$root/"
  rm "$root/backend.tf"
  export TF_VAR_node_name=$name
  TF_VAR_guests=$(jq -c --arg n "$name" '.[$n].guests // {}' "$manifest")
  export TF_VAR_guests
  if [[ -f $target ]]; then
    [[ $TF_VAR_guests == '{}' ]] || { echo "Conflicting guest declarations for $name" >&2; exit 1; }
    cp "$target" "$root/host.tf"
  fi
  terraform -chdir="$root" init -lockfile=readonly -backend=false >/dev/null
  terraform -chdir="$root" plan -input=false -refresh=false -out=proposal >/dev/null
  terraform -chdir="$root" show -json proposal > "$root/plan.json"
  jq -e --arg allowed '' -f deploy/validate-plan.jq "$root/plan.json" >/dev/null
  jq -ce --arg node "$name" \
    --argjson generation "$(jq --arg n "$name" '.[$n].generation' "$manifest")" '
    if .complete != true or .errored then error("Incomplete proposal") else
    {node:$node, generation:$generation, resources: [
      .resource_changes[]? | select(.mode == "managed") |
      {address,type, after:(.change.after | {node_name,name,vm_id,
        map:[.map[]? | {node,id,path,iommu_group,subsystem_id}],
        usb:[.usb[]? | {host,mapping}], hostpci:[.hostpci[]? | {id,mapping,mdev}],
        network_device:[.network_device[]? | {bridge}],
        cpu:[.cpu[]? | {cores,sockets}], memory:[.memory[]? | {dedicated}],
        clone:[.clone[]? | {node_name,vm_id}],
        disk:[.disk[]? | {interface,datastore_id,size}],
        initialization:[.initialization[]? | {datastore_id}],
        efi_disk:[.efi_disk[]? | {datastore_id}], tpm_state:[.tpm_state[]? | {datastore_id}]})}
    ]} end' "$root/plan.json" >> "$work/proposals"
done
touch "$work/proposals"
jq -s --arg base "$base" --arg head "$head" '{base:$base, head:$head, hosts:.}' "$work/proposals"
