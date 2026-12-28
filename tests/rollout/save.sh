#!/usr/bin/env bash
# Local stand-in for wrangler r2 object put. Saving happens after apply
# and before the real SSH, TLS, power and guest-agent checks.
set -euo pipefail
: "${round:?}"
[[ $1 == r2 && $2 == object && $3 == put && $5 == --file && $7 == --remote ]]
case "$4" in
  homelab-recovery/enroll/*) cp "$6" "$round/ledger.json" ;;
  homelab-recovery/terraform/"$HOMELAB_NODE"/*)
    cp "$6" "$round/$HOMELAB_NODE.tfstate"
    echo "exported $HOMELAB_NODE" >> "$round/events"
    if [[ ${pause:-} == "$HOMELAB_NODE" ]]; then
      ssh -n -F "$HOMELAB_SSH_CONFIG" "$HOMELAB_NODE" qm suspend 302
      echo "paused $HOMELAB_NODE" >> "$round/events"
    fi ;;
  *) exit 1 ;;
esac
