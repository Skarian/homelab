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
source "$repo/scripts/progress.sh"
report=${GITHUB_STEP_SUMMARY:-/dev/stderr}
commit=$(git -C "$repo" rev-parse HEAD)
enroll() { curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/$1" "${@:2}"; }
cloudflare() {
  curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
    "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/$1" "${@:2}"
}
save() {
  local key="homelab-recovery/${TEST_HOST:+$TEST_HOST/}$1"
  progress "Saving R2 export $key"
  "$repo/enroll/node_modules/.bin/wrangler" r2 object put "$key" --file "$2" --remote
  if [[ -n ${TEST_HOST:-} ]]; then echo "$key" >> "$work/test-exports"; fi
}

progress "Reading enrolled hosts and exporting enrollment records"
enroll hosts > "$work/records.json"
enroll export > "$work/enroll-export.json"
save "enroll/$(date -u +%Y%m%dT%H%M%SZ).json" "$work/enroll-export.json"
jq -e .open "$work/records.json" > /dev/null || echo "Enrollment is closed until restored records are confirmed." >> "$report"
jq -r --slurpfile desired "${HOSTS_FILE:-$repo/hosts.json}" '.hosts | to_entries[] | select(.value.address
  and .value.name == .key and $desired[0][.key].generation == .value.generation)
  | [.key, .value.address] | @tsv' \
  "$work/records.json" > "$work/hosts.tsv"
if [[ ! -s $work/hosts.tsv ]]; then echo "No enrolled hosts; nothing to deploy." >> "$report"; exit 0; fi

desired=${HOSTS_FILE:-$repo/hosts.json}
# Until a handoff is explicit, a second probe must never start against the same backup.
jq -e --slurpfile hosts "$work/records.json" '
  [to_entries[] | select(.value.guests.probe) | .key] as $owners |
  if any(keys[]; test("^[a-z][a-z0-9-]*$") | not) then error("Invalid host name")
  elif ($owners | length) > 1 or any($hosts[0].hosts | to_entries[];
    .value.backup and $owners != [] and .key != $owners[0])
  then error("Stop and retire the previous probe before moving it") else true end' "$desired"

deploy_node() (
  set -e
  node=$1 address=$2 records=$work/records.json
  if [[ -z ${TEST_HOST:-} ]]; then
    work=$work/nodes/$node
    mkdir -p "$work"
    export HOMELAB_WORKDIR=$work TF_DATA_DIR=$work/terraform TF_CLI_ARGS_init="-backend-config=key=production/$node/terraform.tfstate"
  fi
  ROLLOUT=$(jq -nc --arg node "$node" --arg commit "$commit" '{hosts:[$node],commit:$commit,run:env.GITHUB_RUN_ID}')
  export ROLLOUT
  trap 'if (( $? )); then progress "$node failed at $(cat "$work/stage")"; fi' EXIT
  progress "Configuring pinned SSH, Proxmox CA and DNS for $node.$domain"
  jq -r --arg h "$node" --arg n "$node.$domain" '.hosts[$h].host_keys | split("\n")[] | select(. != "")
    | "\($n) " + (split(" ")[0:2] | join(" "))' "$records" > "$work/known_hosts"
  jq -r --arg h "$node" '.hosts[$h].ca' "$records" > "$work/pve-ca.pem"
  printf 'Host %s\n  HostName %s\n  HostKeyAlias %s.%s\n  User root\n' "$node" "$address" "$node" "$domain" > "$work/ssh_config"
  printf '[proxmox]\n%s ansible_host=%s\n' "$node" "$node" > "$work/inventory.ini"
  record=$(jq -n --arg n "$node.$domain" --arg a "$address" '{type: "A", name: $n, content: $a, proxied: false, ttl: 60} + (if env.TEST_HOST then {comment: $n} else {} end)')
  id=$(cloudflare "dns_records?type=A&name=$node.$domain" | jq -r --arg node "$node.$domain" '
    .result[0] | if env.TEST_HOST and .id and .comment != $node then error("Unrelated DNS record") else .id // empty end')
  cloudflare "dns_records${id:+/$id}" -X "$([[ -n $id ]] && echo PUT || echo POST)" --data "$record" |
    jq -er '.result.id' > /dev/null
  printf 'Host *\n  StrictHostKeyChecking yes\n  UserKnownHostsFile %s\n' "$work/known_hosts" >> "$work/ssh_config"
  TF_VAR_guests=$(jq -c --arg node "$node" '.[$node].guests // {}' "$desired")
  export TF_VAR_guests
  export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$node
  export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$node.$domain:8006/ TF_VAR_node_name=$node
  generation=$(jq -r --arg h "$node" '.hosts[$h].generation' "$records")
  token=$(printf '%s' "$DEPLOY_TOKEN:backup:$node:$generation" | sha256sum | cut -d' ' -f1)
  jq --arg token "$token" --arg path "${TEST_HOST:-homelab}/probe" --arg node "$node" --slurpfile desired "$desired" '
    .hosts[$node] | {
      backup_url: (env.ENROLL_URL + "/backup/" + $node), backup_token: $token,
      initialize_backup: ($desired[0][$node].initialize_backup == true and .generation == 1 and .state == "joined"),
      backup_repository: ("rclone:gdrive:" + $path), backup_password: env.RESTIC_PASSWORD, rclone_config: env.RCLONE_DRIVE_CONFIG
    }' "$records" > "$work/backup.json"
  status=0
  "$repo/scripts/deploy.sh" -e "@$work/backup.json" || status=$?
  failed_stage=$(cat "$work/stage")
  if (( status )); then
    log_event "Deployment failed at $failed_stage (exit $status)"
    set +e
  fi
  (
    set -e
    progress "Exporting Terraform state"
    terraform -chdir="$tf" state pull > "$work/terraform.tfstate"
    save "terraform/$node/$(date -u +%Y%m%dT%H%M%SZ).tfstate" "$work/terraform.tfstate"
  )
  export_status=$?
  if (( status )); then
    log_event "Recovery export exited $export_status"
    echo "$failed_stage" > "$work/stage"
    exit "$status"
  fi

  progress "Recording verified deployment on $node"
  backups=false
  if grep -q $'^probe\t' "$work/guests.tsv"; then backups=true; fi
  enroll "verified/$node" -X POST --data "{\"commit\":\"$commit\",\"backups\":$backups}" > /dev/null
)

failed=0
while read -r name address <&3; do
  set +e
  deploy_node "$name" "$address"
  status=$?
  set -e
  if (( status )); then
    failed=$status
    if [[ -z ${TEST_HOST:-} ]]; then cp "$work/nodes/$name/stage" "$work/stage"; fi
  fi
  echo "- $name at ${commit:0:12} exited $status" >> "$report"
done 3< "$work/hosts.tsv"
if (( ! failed )); then progress "Verified all enrolled targets"; fi
exit "$failed"
