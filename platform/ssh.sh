#!/usr/bin/env bash
set -euo pipefail
work=$HOMELAB_WORKDIR
repo=$(cd "$(dirname "$0")/.." && pwd)
source "$repo/deploy/progress.sh"
source "$repo/platform/guest-agent.sh"
node() {
  local options=()
  if [[ $1 == -n ]]; then options=(-n); shift; fi
  ssh "${options[@]}" -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" "$@"
}
: > "$work/guest_known_hosts"
: > "$work/guest-ssh-config"
while read -r name id ip _ <&3; do
  progress "Waiting for guest $name (VM $id) to report its SSH host key"
  while :; do
    result=$(guest_answer "$name (VM $id)" node -n qm guest exec "$id" -- cat /etc/ssh/ssh_host_ed25519_key.pub)
    if key=$(jq -er 'select(.exitcode == 0)."out-data" | select(length > 0)' <<< "$result"); then break; fi
    sleep 2
  done
  progress "Installing temporary access for $name on $HOMELAB_NODE"
  echo "$name $key" >> "$work/guest_known_hosts"
  [[ -f $work/run-key ]] || ssh-keygen -q -t ed25519 -N '' -C homelab-run -f "$work/run-key"
  install_key() {
    echo "expiry-time=\"$(date -u -d '+6 hours' +%Y%m%d%H%M)\" $(cat "$work/run-key.pub")" |
      node qm guest exec "$id" --pass-stdin 1 -- sh -ec "'echo ssh_deletekeys: false > /etc/cloud/cloud.cfg.d/99-homelab-ssh.cfg
      install -d -o debian -g debian -m 700 /home/debian/.ssh
      cd /home/debian/.ssh
      if test -f authorized_keys; then sed -i \"/ homelab-run\$/d\" authorized_keys; fi
      cat >> authorized_keys
      chown debian: authorized_keys
      chmod 600 authorized_keys'"
  }
  guest_answer "$name (VM $id)" install_key |
    jq -e '.exitcode == 0'
  cat >> "$work/guest-ssh-config" <<EOF
Host $name
  HostName $ip
  HostKeyAlias $name
  User debian
  ProxyJump $HOMELAB_NODE
  IdentityFile $work/run-key
  UserKnownHostsFile $work/guest_known_hosts
EOF
done 3< "$work/guests.tsv"
cat "$HOMELAB_SSH_CONFIG" >> "$work/guest-ssh-config"
