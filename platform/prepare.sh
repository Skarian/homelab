#!/usr/bin/env bash
# Run only for the platform resources in this host's applied Terraform state.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$HOMELAB_WORKDIR/platform
source "$repo/deploy/progress.sh"
source "$repo/platform/guest-agent.sh"
mkdir -p "$work"
node() { ssh -n -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" "$@"; }
jq -er 'to_entries[] | select(.key=="management" or .key=="backup") |
  [.key, .value] | @tsv' "$HOMELAB_WORKDIR/platform.json" > "$work/ids"
echo '[platform]' > "$work/hosts.ini"
> "$work/guests.tsv"
while read -r name id; do
  [[ $id =~ ^[0-9]+$ ]] || { echo "Invalid VM ID for $name in Terraform placement" >&2; exit 1; }
  node qm config "$id" | grep -Fxq "name: $name" ||
    { echo "Could not confirm that VM $id is $name on $HOMELAB_NODE" >&2; exit 1; }
  status=$(node qm status "$id")
  if [[ $status == 'status: stopped' ]]; then
    echo "Leaving stopped $name (VM $id) untouched"
    continue
  elif [[ $status != 'status: running' ]]; then
    echo "Cannot verify the state of $name (VM $id)" >&2
    exit 1
  fi
  deadline=$((SECONDS + 300))
  last=
  until failure=$(node qm guest cmd "$id" ping 2>&1 >/dev/null); do
    code=$?
    if [[ $last != "$code $failure" ]]; then
      echo "Guest agent ping on $name (VM $id) exited $code. $failure" >&2
      last="$code $failure"
    fi
    (( SECONDS < deadline )) || { echo "Guest agent unavailable on $name after 300 seconds" >&2; exit 1; }
    sleep 3
  done
  result=$(guest_answer "$name (VM $id)" node qm guest exec "$id" --timeout 1800 -- cloud-init status --wait --long)
  # Proxmox returns only the process ID when the wait runs out.
  if jq -e '.exitcode == null and .signal == null' <<<"$result" >/dev/null; then
    progress "the first boot of $name (VM $id), which did not finish in 30 minutes. Reboot that VM in Proxmox, then deploy again"
    exit 1
  fi
  jq -e 'if .exitcode == 0 then true else
      error(["cloud-init failed (exit \(.exitcode // "unknown"), signal \(.signal // "none"))",
        ."out-data", ."err-data"] | map(select(. != null)) | join("\n")) end' <<<"$result"
  address=$(guest_answer "$name (VM $id)" node homelab-ip "$name" --with-id)
  [[ $address == "$name $id "* ]] || { echo "Wrong VM for $name" >&2; exit 1; }
  echo "$address" >> "$work/guests.tsv"
  echo "$name" >> "$work/hosts.ini"
done < "$work/ids"
[[ -s $work/guests.tsv ]] || exit 0
HOMELAB_WORKDIR=$work bash "$repo/platform/ssh.sh"
[[ -z ${CREDENTIAL_ROTATION:-} ]] || exit 0
ANSIBLE_SSH_ARGS="-o ConnectTimeout=60 -F $work/guest-ssh-config" ansible-playbook -i "$work/hosts.ini" "$repo/platform/base.yml"
