#!/usr/bin/env bash
set -euo pipefail
command -v proxbase >/dev/null || exit 0
status=0
for cluster in target trial; do
  if [[ -d ${XDG_DATA_HOME:-$HOME/.local/share}/proxbase/clusters/$cluster ]]; then
    proxbase destroy "$cluster" --yes || status=1
  fi
done
exit "$status"
