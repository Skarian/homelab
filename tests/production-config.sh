#!/usr/bin/env bash
# Exercise the workflow resolver with an unrelated fork's checked-in value.
set -euo pipefail
script="$PWD/config/production.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir config
echo upstream.example > config/domain
export GITHUB_ENV="$tmp/output"

resolve() {
  : > "$GITHUB_ENV"
  LAB_DOMAIN=$1 OP_VAULT=$2 bash "$script"
}

resolve '' ''
[[ $(<"$GITHUB_ENV") == $'DOMAIN=upstream.example\nVAULT=upstream.example' ]]
resolve lab.example ''
[[ $(<"$GITHUB_ENV") == $'DOMAIN=lab.example\nVAULT=lab.example' ]]
resolve lab.example 'Existing vault'
[[ $(<"$GITHUB_ENV") == $'DOMAIN=lab.example\nVAULT=Existing vault' ]]
for invalid in 'lab.example-staging' 'Homelab-Staging' 'path/name' 'trailing ' $'vault\nOTHER=bad'; do
  if resolve lab.example "$invalid" 2>/dev/null; then exit 1; fi
  [[ ! -s $GITHUB_ENV ]]
done
if resolve $'lab.example\nOTHER=bad' '' 2>/dev/null; then exit 1; fi
[[ ! -s $GITHUB_ENV ]]
