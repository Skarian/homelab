#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $1 =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$1" HEAD
git diff --name-only --no-renames "$1" HEAD -- . ':(exclude)*.md' |
  jq -Rse '
    split("\n") | map(select(length > 0)) |
    select(length > 0 and all(.[]; . == "config/tunnels.json" or test("^terraform/hosts/[a-z][a-z0-9-]*[.]tf$"))) |
    map(select(. != "config/tunnels.json") | ltrimstr("terraform/hosts/") | rtrimstr(".tf")) | unique'
