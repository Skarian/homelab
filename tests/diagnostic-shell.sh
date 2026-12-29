#!/usr/bin/env bash
# Exercise the trusted curl path without network access or any credentials.
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export HOMELAB_WORKDIR=$work HOMELAB_PRIVATE_LOG=$work/private.log
export GITHUB_STEP_SUMMARY=$work/summary
export DEPLOY_TOKEN=private-lab-token
source "$repo/deploy/progress.sh"

curl() {
  local out
  while (($#)); do
    if [[ $1 == --output ]]; then out=$2; shift; fi
    shift
  done
  echo "$out" > "$work/reply-file"
  case "$fixture" in
    ok) printf '%s' 'private success' > "$out"; echo 'HTTP 200';;
    denied)
      echo '{"message":"access denied private-lab-token","errors":{"cores":"too many cores"},"grant":"private-grant"}' > "$out"
      echo 'HTTP 422 method POST cf-ray abc reference trace-id'
      return 22;;
    dropped) echo 'private partial payload' > "$out"; echo 'HTTP 200'; echo 'TLS connection lost' >&2; return 18;;
  esac
}
for fixture in ok denied dropped; do
  code=0
  private_request -H "Authorization: Bearer $DEPLOY_TOKEN" https://lab.test/fixture > "$work/result" 2> "$work/$fixture" || code=$?
  test ! -e "$(cat "$work/reply-file")"
  if [[ $fixture == ok ]]; then
    test "$code" = 0 && test "$(cat "$work/result")" = 'private success'
    test ! -s "$work/ok"
  elif [[ $fixture == denied ]]; then
    test "$code" = 22
    test ! -s "$work/result"
    grep -q 'access denied' "$work/denied"
    grep -q 'too many cores' "$work/denied"
    grep -q 'HTTP 422.*trace-id' "$work/denied"
  else
    test "$code" = 18
    test ! -s "$work/result"
    grep -q 'TLS connection lost' "$work/dropped"
  fi
  if grep -q private "$work/$fixture"; then exit 1; fi
done
test -s "$work/warnings"
{
  set +e
  ( set -e; echo private-argument | (exit 12) | cat )
  status=$?
  set -e
} 2> "$work/pipeline"
test "$status" = 12
grep -q 'exit 12 pipeline \[0 12 0\]' "$work/pipeline"
if grep -q private-argument "$work/pipeline"; then exit 1; fi
echo "Preserved the HTTP error and failing pipeline status without recording payloads or credentials."

source "$repo/proxmox/api-token.sh"
export HOMELAB_SSH_CONFIG="$work/test profile"
ssh() {
  if [[ $* == *'token add'* ]]; then
    echo '{"full-tokenid":"temporary","value":"hidden-value"}'
  else
    [[ $* == *'token remove'* && $3 == "$HOMELAB_SSH_CONFIG" ]] || return 99
    return "$revoke"
  fi
}
for revoke in 0 43; do
  for original in 0 15; do
    result=0
    (pve_token test; test "$TF_VAR_pve_api_token" = 'temporary=hidden-value' || exit 98; exit "$original") \
      > "$work/out" 2> "$work/revoke" || result=$?
    test "$result" = "$((original ? original : revoke))"
    if (( revoke )); then grep -q "exit 43, original exit $original" "$work/revoke"; fi
    if grep -q hidden-value "$work/revoke"; then exit 1; fi
  done
done
echo "Token cleanup preserves both exit codes without printing credentials."
