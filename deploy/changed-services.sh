#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $1 =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$1" HEAD
git diff --name-only --no-renames "$1" HEAD -- . ':(exclude)*.md' |
  jq -Rse '
    split("\n") | map(select(length > 0) | split("/")) |
    select(length > 0 and all(.[]; .[0:2] == ["config","services"] and length >= 4)) |
    map(.[2]) | unique'
