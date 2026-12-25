#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $1 =~ ^[0-9a-f]{40}$ ]]
git merge-base --is-ancestor "$1" HEAD
git diff --name-only --no-renames "$1" HEAD -- . ':(exclude)*.md' |
  jq -Rse '
    split("\n") | map(select(length > 0) | split("/")) |
    select(length > 0 and all(.[];
      (.[0:2] == ["config","services"] and length >= 4) or
      (.[0:2] == ["terraform","hosts"] and length == 3 and (.[2] | test("^[a-z][a-z0-9-]*[.]tf$"))))) |
    {services: map(select(.[0] == "config") | .[2]) | unique,
     hosts: map(select(.[0] == "terraform") | .[2] | rtrimstr(".tf")) | unique}'
