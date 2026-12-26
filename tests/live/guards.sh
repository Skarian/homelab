#!/usr/bin/env bash
# No provider calls. Keep the callback and cleanup pinned to one disposable run.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export tmp HOMELAB_WORKDIR=$tmp TEST_HOST=lab-91-1
export GITHUB_EVENT_NAME=workflow_dispatch GITHUB_REF=refs/heads/main GITHUB_RUN_ID=91 GITHUB_RUN_ATTEMPT=1
export LIVE_TEST=1 CLOUDFLARE_ACCOUNT_ID=0123456789abcdef0123456789abcdef
export AWS_ACCESS_KEY_ID=fake AWS_SECRET_ACCESS_KEY=fake CLOUDFLARE_API_TOKEN=fake
source tests/live/replacement.sh
trial_api() {
  jq -n --arg run "$callback" --arg host "$TEST_HOST" '{hosts:{($host):{generation:2,run:$run}}}'
}
sleep() { echo retry >> "$tmp/retries"; }
curl() {
  [[ $* == *"/objects/lab-91-1/ready-2.json" ]] || return 1
  if [[ ! -e $tmp/retries ]]; then echo "$code"; else echo 200; fi
}
callback=14 code=200
if wait_for_guest 2; then exit 1; fi
callback=91 code=403
if wait_for_guest 2; then exit 1; fi
test ! -e "$tmp/retries"
code=404
wait_for_guest 2
grep -Fx retry "$tmp/retries"

curl() {
  local state="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com/homelab-state/testing/lab-91-1/terraform.tfstate"
  case "$*" in
    *"--head $state.tflock") echo "$lock" ;;
    *"--head $state") if [[ -e $tmp/deleted ]]; then echo 404; else echo 200; fi ;;
    *"-X DELETE $state") touch "$tmp/deleted"; echo 204 ;;
    *) return 1 ;;
  esac
}
export -f curl
export lock=200 PARENT_RESULT=failure
if bash tests/live/state.sh; then exit 1; fi
lock=404
if GITHUB_RUN_ID='../production' bash tests/live/state.sh; then exit 1; fi
if PARENT_RESULT=success bash tests/live/state.sh; then exit 1; fi
test ! -e "$tmp/deleted"
bash tests/live/state.sh
test -e "$tmp/deleted"
PARENT_RESULT=success bash tests/live/state.sh
