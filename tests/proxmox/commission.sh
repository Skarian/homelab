#!/usr/bin/env bash
# One real virtual node, a local vault double and no provider permissions.
(
  set -euo pipefail
  umask 077
  simulated=$(mktemp -d)
  trap 'rm -rf -- "$simulated"' EXIT
  ip=$(node ip -j -4 addr show vmbr0 | jq -er '.[0].addr_info[0].local')
  dashboard management "echo '$ip pve1.lab.test' | sudo tee -a /etc/hosts >/dev/null"
  PYTHONPATH=tests python3 -B -c 'import recovery;print(recovery.CLI)' > "$simulated/op"
  chmod 700 "$simulated/op"
  cd "$simulated"
  mkdir -p nodes/pve1
  ln -s "$workdir/platform" nodes/pve1/platform
  sed "s/^Host $HOMELAB_NODE$/Host pve1/" "$HOMELAB_SSH_CONFIG" > nodes/pve1/ssh_config
  printf 'pve1\t127.0.0.1\t-\n' > hosts.tsv
  echo '{"hosts":{"pve1":{"name":"pve1","address":"127.0.0.1","generation":1,"state":"joined"}}}' > records.json
  echo '[]' > db.json
  export PATH=$PWD:$PATH DOMAIN=lab.test OP_SERVICE_ACCOUNT_TOKEN=fake MODE=""
  export RECOVERY_VAULT_ID=vvvvvvvvvvvvvvvvvvvvvvvvvv
  # Simulate disconnection after the provider issued its one-time value.
  if MODE=before-save python3 -B "$repo/deploy/commission.py" "$PWD"; then exit 1; fi
  jq -e 'length == 2 and .[1].fields[1].value == "pending:homelab"' db.json
  python3 -B "$repo/deploy/commission.py" "$PWD"
  jq -e 'length==4' db.json
  cp db.json issued
  MODE=readonly python3 -B "$repo/deploy/commission.py" "$PWD" | grep -F 'Updated 0 remotes.'
  cmp issued db.json
  if MODE=different python3 -B "$repo/deploy/commission.py" "$PWD"; then exit 1; fi
  echo "Verified native fleet access, credential reuse and mismatched login refusal"
)
