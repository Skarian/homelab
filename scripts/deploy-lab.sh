#!/usr/bin/env bash
# Deploy the real lab: build verified access from enrollment records, point DNS at each
# host's Tailscale address, run deploy.sh, record the verified commit per host, and save
# private recovery exports. Needs Tailscale access to tag:homelab and these variables:
# ENROLL_URL DEPLOY_TOKEN CLOUDFLARE_API_TOKEN CLOUDFLARE_ZONE_ID
# AWS_ENDPOINT_URL_S3 AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD RCLONE_DRIVE_CONFIG
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
export HOMELAB_WORKDIR=${HOMELAB_WORKDIR:-$(mktemp -d)}
work=$HOMELAB_WORKDIR domain=${DOMAIN:-skaria.cloud}
tf=${TF_DIR:-$repo/terraform}
report=${GITHUB_STEP_SUMMARY:-/dev/stderr}
commit=$(git -C "$repo" rev-parse HEAD)
enroll() { curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/$1" "${@:2}"; }
cloudflare() {
  curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
    "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/$1" "${@:2}"
}
save() {
  local key="homelab-recovery/${TEST_HOST:+$TEST_HOST/}$1"
  echo "Saving R2 export $key"
  "$repo/enroll/node_modules/.bin/wrangler" r2 object put "$key" --file "$2" --remote
  if [[ -n ${TEST_HOST:-} ]]; then echo "$key" >> "$work/test-exports"; fi
}

enroll hosts > "$work/records.json"
enroll export > "$work/enroll-export.json"
save "enroll/$(date -u +%Y%m%dT%H%M%SZ).json" "$work/enroll-export.json"
jq -e .open "$work/records.json" > /dev/null || echo "Enrollment is closed until restored records are confirmed." >> "$report"
jq -r --slurpfile desired "${HOSTS_FILE:-$repo/hosts.json}" '.hosts | to_entries[] | select(.value.address
  and .value.name == .key and $desired[0][.key].generation == .value.generation)
  | [.key, .value.address] | @tsv' \
  "$work/records.json" > "$work/hosts.tsv"
if [[ ! -s $work/hosts.tsv ]]; then echo "No enrolled hosts; nothing to deploy." >> "$report"; exit 0; fi

printf '[proxmox]\n' > "$work/inventory.ini"
: > "$work/ssh_config"
: > "$work/known_hosts"
: > "$work/pve-ca.pem"
while IFS=$'\t' read -r name address; do
  echo "Configuring pinned SSH, Proxmox CA and DNS for $name.$domain"
  jq -r --arg h "$name" --arg n "$name.$domain" '.hosts[$h].host_keys | split("\n")[] | select(. != "")
    | "\($n) " + (split(" ")[0:2] | join(" "))' "$work/records.json" >> "$work/known_hosts"
  jq -r --arg h "$name" '.hosts[$h].ca' "$work/records.json" >> "$work/pve-ca.pem"
  printf 'Host %s\n  HostName %s\n  HostKeyAlias %s.%s\n  User root\n' "$name" "$address" "$name" "$domain" >> "$work/ssh_config"
  echo "$name ansible_host=$name" >> "$work/inventory.ini"
  record=$(jq -n --arg n "$name.$domain" --arg a "$address" '{type: "A", name: $n, content: $a, proxied: false, ttl: 60}')
  id=$(cloudflare "dns_records?type=A&name=$name.$domain" | jq -r '.result[0].id // empty')
  if [[ -n ${TEST_HOST:-} && -n $id ]]; then echo "Test DNS name already exists"; exit 1; fi
  cloudflare "dns_records${id:+/$id}" -X "$([[ -n $id ]] && echo PUT || echo POST)" --data "$record" |
    jq -er '.result.id' > "$work/dns-id"
done < "$work/hosts.tsv"
printf 'Host *\n  StrictHostKeyChecking yes\n  UserKnownHostsFile %s\n' "$work/known_hosts" >> "$work/ssh_config"

node=$(jq -r .node_name "$tf/deployment.auto.tfvars.json")
cut -f1 "$work/hosts.tsv" | grep -Fxq "$node" || { echo "Waiting for declared application host $node" >> "$report"; exit 1; }
export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$node
export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$node.$domain:8006/ TF_VAR_node_name=$node
jq -n --arg path "${TEST_HOST:-homelab}/probe" \
  '{backup_repository: ("rclone:gdrive:" + $path), backup_password: env.RESTIC_PASSWORD, rclone_config: env.RCLONE_DRIVE_CONFIG}' > "$work/backup.json"
result=failed
if "$repo/scripts/deploy.sh" -e "@$work/backup.json"; then result=verified; fi
terraform -chdir="$tf" state pull > "$work/terraform.tfstate"
save "terraform/$(date -u +%Y%m%dT%H%M%SZ).tfstate" "$work/terraform.tfstate"

echo "| Host | Enrollment | Deployment of \`${commit:0:12}\` |" >> "$report"
echo "| --- | --- | --- |" >> "$report"
while IFS=$'\t' read -r name _; do
  if [[ $result == verified ]]; then enroll "verified/$name" -X POST --data "{\"commit\":\"$commit\"}" > /dev/null; fi
  echo "| $name | $(jq -r --arg h "$name" '.hosts[$h].state' "$work/records.json") | $result |" >> "$report"
done < "$work/hosts.tsv"
[[ $result == verified ]]
