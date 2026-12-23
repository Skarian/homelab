#!/usr/bin/env bash
set -euo pipefail
guest=${2:?Usage: compose-data.sh backup|restore guest}
identity=${HOMELAB_NODE:?Set HOMELAB_NODE to the source node ID}.$guest
[[ $1 == backup || $1 == restore ]] || { echo "Unknown action: $1" >&2; exit 2; }
remote() { ssh -F "$HOMELAB_WORKDIR/guest-ssh-config" "$guest" "$@"; }
echo "$1 Compose files for $identity"
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
case $1 in
  backup)
    remote 'sudo systemd-run --quiet --wait --pipe --collect bash -se' > "$archive" <<'BACKUP'
project=/opt/homelab/compose.yml
test -d /srv/homelab
if [[ -f $project ]]; then
  running=$(docker ps -q --filter label=com.docker.compose.project=homelab)
  if [[ -n $running ]]; then
    trap 'docker start $running >/dev/null || exit 1' EXIT
    docker stop $running >&2
  fi
fi
tar -C /srv/homelab -cf - .
BACKUP
    tar -tf "$archive" >/dev/null
    restic backup --host "$identity" --stdin --stdin-filename "$guest.tar" < "$archive" ;;
  restore)
    restic dump --host "$identity" latest "/$guest.tar" > "$archive"
    remote 'set -e; test ! -e /opt/homelab/compose.yml; test ! -e /srv/homelab
      dir=$(sudo mktemp -d /srv/restore.XXXXXX)
      sudo tar -C "$dir" -xf -
      sudo mv -T "$dir" /srv/homelab' < "$archive" ;;
esac
