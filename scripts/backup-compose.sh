#!/usr/bin/env bash
set -euo pipefail
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export HOMELAB_WORKDIR=$work HOMELAB_SSH_CONFIG=$work/ssh_config
export RCLONE_CONFIG=$work/rclone.conf RESTIC_REPOSITORY=rclone:gdrive:homelab/compose
printf '%s\n' "$RCLONE_DRIVE_CONFIG" > "$RCLONE_CONFIG"
if [[ ${1:-} == initialize ]]; then restic init; exit 0; fi
curl -fsS --max-time 30 -H "Authorization: Bearer $DEPLOY_TOKEN" "https://enroll.$DOMAIN/hosts" > "$work/records"
jq -r 'to_entries[] | .key as $node | .value as $host | ($host.guests // {}) | to_entries[] |
  select(.value.app) | [$node,$host.generation,.key,.value.app] | @tsv' hosts.json > "$work/apps"
while read -r node generation guest app <&3; do
  [[ -f apps/$app/compose.yml ]] || continue
  [[ $node =~ ^[a-z][a-z0-9-]*$ && $guest =~ ^[a-z][a-z0-9-]*$ ]]
  address=$(jq -er --arg n "$node" --argjson g "$generation" '.hosts[$n] | select(.generation == $g and .verified_commit) | .address' "$work/records")
  jq -er --arg n "$node" '.hosts[$n].host_keys | split("\n")[] | select(. != "") | "\($n) \(.)"' "$work/records" > "$work/known_hosts"
  printf 'Host %s\n  HostName %s\n  HostKeyAlias %s\n  User root\nHost *\n  StrictHostKeyChecking yes\n  UserKnownHostsFile %s\n' \
    "$node" "$address" "$node" "$work/known_hosts" > "$HOMELAB_SSH_CONFIG"
  export HOMELAB_NODE=$node
  restic cat config >/dev/null
  ssh -n -F "$HOMELAB_SSH_CONFIG" "$node" homelab-ip "$guest" --with-id > "$work/guests.tsv"
  read -r name id ip < "$work/guests.tsv"
  [[ $name == "$guest" && $id =~ ^[0-9]+$ && -n $ip ]]
  bash scripts/guest-ssh.sh
  bash scripts/compose-data.sh backup "$guest"
done 3< "$work/apps"
