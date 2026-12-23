#!/usr/bin/env bash
set -euo pipefail
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export HOMELAB_WORKDIR=$work HOMELAB_SSH_CONFIG=$work/ssh_config
export RCLONE_CONFIG=$work/rclone.conf RESTIC_REPOSITORY=rclone:gdrive:${TEST_HOST:-homelab}/compose
printf '%s\n' "$RCLONE_DRIVE_CONFIG" > "$RCLONE_CONFIG"
if [[ ${1:-} == initialize ]]; then restic init; exit 0; fi
DOMAIN=${DOMAIN:-$(<config/domain)}
curl -fsS --max-time 30 -H "Authorization: Bearer $DEPLOY_TOKEN" "${ENROLL_URL:-https://enroll.$DOMAIN}/hosts" > "$work/records"
jq -r 'to_entries[] | .key as $node | .value as $host | ($host.guests // {}) | to_entries[] |
  select(.value.app) | [$node,$host.generation,.key,.value.app] | @tsv' "${HOSTS_FILE:-hosts.json}" > "$work/apps"
backup_guest() (
  set -e
  [[ $node =~ ^[a-z][a-z0-9-]*$ && $guest =~ ^[a-z][a-z0-9-]*$ ]]
  address=$(jq -er --arg n "$node" --argjson g "$generation" '.hosts[$n] | select(.generation == $g and .verified_commit) | .address' "$work/records")
  jq -er --arg n "$node" '.hosts[$n].host_keys | split("\n")[] | select(. != "") | "\($n) \(.)"' "$work/records" > "$work/known_hosts"
  printf 'Host %s\n  HostName %s\n  HostKeyAlias %s\n  User root\nHost *\n  StrictHostKeyChecking yes\n  UserKnownHostsFile %s\n' \
    "$node" "$address" "$node" "$work/known_hosts" > "$HOMELAB_SSH_CONFIG"
  export HOMELAB_NODE=$node
  timeout 60 ssh -n -F "$HOMELAB_SSH_CONFIG" "$node" homelab-ip "$guest" --with-id > "$work/guests.tsv"
  read -r name id ip < "$work/guests.tsv"
  [[ $name == "$guest" && $id =~ ^[0-9]+$ && -n $ip ]]
  timeout 120 bash guests/ssh.sh
  bash backups/compose-data.sh backup "$guest"
)
failed=()
checked=false
while read -r node generation guest app <&3; do
  dir=${HOMELAB_SERVICES:-config/services}/$app
  if [[ ! -f $dir/compose.yml ]]; then
    [[ -f $dir/app.yml || $app == probe-stopped ]] && continue
    echo "Missing service definition for $node.$guest in $dir" >&2
    failed+=("$node.$guest")
    continue
  fi
  if ! $checked; then restic cat config >/dev/null; checked=true; fi
  set +e
  backup_guest
  status=$?
  set -e
  if (( status )); then failed+=("$node.$guest"); fi
done 3< "$work/apps"
if (( ${#failed[@]} )); then echo "Backup failed for ${failed[*]}" >&2; exit 1; fi
