#!/usr/bin/env bash
# Run only for the platform resources in this host's applied Terraform state.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$HOMELAB_WORKDIR/platform
mkdir -p "$work"
node() { ssh -n -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" "$@"; }
jq -er 'to_entries[] | select(.key=="management" or .key=="backup") |
  [.key, .value] | @tsv' "$HOMELAB_WORKDIR/platform.json" > "$work/ids"
echo '[platform]' > "$work/hosts.ini"
> "$work/guests.tsv"
while read -r name id; do
  [[ $id =~ ^[0-9]+$ ]]
  node qm config "$id" | grep -Fxq "name: $name"
  status=$(node qm status "$id")
  if [[ $status == 'status: stopped' ]]; then
    echo "Leaving stopped $name (VM $id) untouched"
    continue
  elif [[ $status != 'status: running' ]]; then
    echo "Cannot verify the state of $name (VM $id)" >&2
    exit 1
  fi
  deadline=$((SECONDS + 300))
  until node qm guest cmd "$id" ping >/dev/null 2>&1; do
    (( SECONDS < deadline )) || { echo "Guest agent unavailable on $name" >&2; exit 1; }
    sleep 3
  done
  node qm guest exec "$id" --timeout 600 -- cloud-init status --wait --long |
    jq -e 'if .exitcode == 0 then true else error(."out-data" // ."err-data" // "cloud-init failed") end'
  address=$(node homelab-ip "$name" --with-id)
  [[ $address == "$name $id "* ]] || { echo "Wrong VM for $name" >&2; exit 1; }
  echo "$address" >> "$work/guests.tsv"
  echo "$name" >> "$work/hosts.ini"
done < "$work/ids"
[[ -s $work/guests.tsv ]] || exit 0
HOMELAB_WORKDIR=$work bash "$repo/platform/ssh.sh"
[[ -z ${CREDENTIAL_ROTATION:-} ]] || exit 0
ANSIBLE_SSH_ARGS="-F $work/guest-ssh-config" ansible-playbook -i "$work/hosts.ini" "$repo/platform/base.yml"
