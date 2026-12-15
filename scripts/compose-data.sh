#!/usr/bin/env bash
# Run after deploying the VM without its app. Only the runner needs Restic access.
set -euo pipefail
guest=${2:?Usage: compose-data.sh backup|restore guest}
[[ $1 == backup || $1 == restore ]] || { echo "Unknown action: $1" >&2; exit 2; }
remote() { ssh -F "$HOMELAB_WORKDIR/guest-ssh-config" "$guest" "$@"; }
echo "$1 Compose files for $guest"
remote 'test ! -e /opt/homelab/compose.yml'
# Restic 0.16 accepts a truncated stdin stream if SSH fails. Stage complete archives.
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
case $1 in
  backup)
    remote 'sudo tar -C /srv/homelab -cf - .' > "$archive"
    restic backup --host "$guest" --stdin --stdin-filename "$guest.tar" < "$archive" ;;
  restore)
    restic dump --host "$guest" latest "/$guest.tar" > "$archive"
    remote 'set -e; test ! -e /srv/homelab
      dir=$(sudo mktemp -d /srv/restore.XXXXXX)
      sudo tar -C "$dir" -xf -
      sudo mv -T "$dir" /srv/homelab' < "$archive" ;;
esac
