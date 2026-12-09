#!/usr/bin/env bash
# Deploy the real lab: build verified access from enrollment records, point DNS at each
# host's Tailscale address, run deploy.sh, record the verified commit per host, and save
# private recovery exports. Needs Tailscale access to tag:homelab and these variables:
# ENROLL_URL DEPLOY_TOKEN CLOUDFLARE_API_TOKEN CLOUDFLARE_ZONE_ID
# TF_TOKEN_app_terraform_io TF_CLOUD_ORGANIZATION RESTIC_PASSWORD RCLONE_DRIVE_CONFIG
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
export HOMELAB_WORKDIR=${HOMELAB_WORKDIR:-$(mktemp -d)}
work=$HOMELAB_WORKDIR domain=skaria.cloud
report=${GITHUB_STEP_SUMMARY:-/dev/stderr}
commit=$(git -C "$repo" rev-parse HEAD)
enroll() { curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/$1" "${@:2}"; }
cloudflare() {
  curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
    "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/$1" "${@:2}"
}
save() { npx --prefix "$repo/enroll" wrangler r2 object put "homelab-recovery/$1" --file "$2" --remote; }

enroll hosts > "$work/records.json"
enroll export > "$work/enroll-export.json"
save "enroll/$(date -u +%Y%m%dT%H%M%SZ).json" "$work/enroll-export.json"
jq -e .open "$work/records.json" > /dev/null || echo "Enrollment is closed until restored records are confirmed." >> "$report"
jq -r --slurpfile desired "$repo/hosts.json" '.hosts | to_entries[] | select(.value.address
  and $desired[0][.value.name].serial == .key and $desired[0][.value.name].generation == .value.generation)
  | [.key, .value.name, .value.address] | @tsv' \
  "$work/records.json" > "$work/hosts.tsv"
if [[ ! -s $work/hosts.tsv ]]; then echo "No enrolled hosts; nothing to deploy." >> "$report"; exit 0; fi

printf '[proxmox]\n' > "$work/inventory.ini"
: > "$work/ssh_config"
: > "$work/known_hosts"
: > "$work/pve-ca.pem"
while IFS=$'\t' read -r serial name address; do
  jq -r --arg s "$serial" --arg n "$name.$domain" '.hosts[$s].host_keys | split("\n")[] | select(. != "")
    | "\($n) " + (split(" ")[0:2] | join(" "))' "$work/records.json" >> "$work/known_hosts"
  jq -r --arg s "$serial" '.hosts[$s].ca' "$work/records.json" >> "$work/pve-ca.pem"
  printf 'Host %s\n  HostName %s\n  HostKeyAlias %s.%s\n  User root\n' "$name" "$address" "$name" "$domain" >> "$work/ssh_config"
  echo "$name ansible_host=$name" >> "$work/inventory.ini"
  record=$(jq -n --arg n "$name.$domain" --arg a "$address" '{type: "A", name: $n, content: $a, proxied: false, ttl: 60}')
  id=$(cloudflare "dns_records?type=A&name=$name.$domain" | jq -r '.result[0].id // empty')
  cloudflare "dns_records${id:+/$id}" -X "$([[ -n $id ]] && echo PUT || echo POST)" --data "$record" > /dev/null
done < "$work/hosts.tsv"
printf 'Host *\n  StrictHostKeyChecking yes\n  UserKnownHostsFile %s\n' "$work/known_hosts" >> "$work/ssh_config"

node=$(jq -r .node_name "$repo/terraform/deployment.auto.tfvars.json")
cut -f2 "$work/hosts.tsv" | grep -Fxq "$node" || { echo "Waiting for declared application host $node" >> "$report"; exit 1; }
export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$node
export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$node.$domain:8006/ TF_VAR_node_name=$node
jq -n --arg p "$RESTIC_PASSWORD" --arg c "$RCLONE_DRIVE_CONFIG" \
  '{backup_repository: "rclone:gdrive:homelab/probe", backup_password: $p, rclone_config: $c}' > "$work/backup.json"
result=failed
if "$repo/scripts/deploy.sh" -e "@$work/backup.json"; then result=verified; fi
terraform -chdir="$repo/terraform" state pull > "$work/terraform.tfstate"
save "terraform/$(date -u +%Y%m%dT%H%M%SZ).tfstate" "$work/terraform.tfstate"

echo "| Host | Enrollment | Deployment of \`${commit:0:12}\` |" >> "$report"
echo "| --- | --- | --- |" >> "$report"
while IFS=$'\t' read -r serial name _; do
  if [[ $result == verified ]]; then enroll "verified/$serial" -X POST --data "{\"commit\":\"$commit\"}" > /dev/null; fi
  echo "| $name | $(jq -r --arg s "$serial" '.hosts[$s].state' "$work/records.json") | $result |" >> "$report"
done < "$work/hosts.tsv"
[[ $result == verified ]]
