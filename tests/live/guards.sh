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
(
  export DOMAIN=lab.test ENROLL_URL=https://enroll.lab.test
  trial_api() {
    [[ $1 == diagnostics ]] || return 1
    echo read >> "$tmp/trial-reads"
    echo '{"events":[{"message":"private failed phase"}],"ignored":"private-extra"}'
  }
  evidence() { jq -e 'keys==["events"] and .events[0].message=="private failed phase"' "$1" >/dev/null; }
  if save_trial_errors; then exit 1; fi
  test ! -e "$tmp/trial-reads"
  ENROLL_URL=https://enroll-test-91-1.lab.test save_trial_errors > "$tmp/public"
  test -s "$tmp/trial-reads"
  test ! -s "$tmp/public"
)
(
  # A refusal must stop the trial unless both its code and its text match.
  export ENROLL_URL=https://enroll-test-91-1.lab.test
  curl() { printf '%s' "$body" > "$tmp/refusal"; printf '%s' "$code"; }
  code=409 body='generation used'
  expect_old_nic_refused 'generation used'
  if expect_old_nic_refused 'no eligible install' 2>"$tmp/mismatch"; then exit 1; fi
  grep -Fq "got 409 'generation used'" "$tmp/mismatch"
  code=200
  if expect_old_nic_refused 'generation used' 2>/dev/null; then exit 1; fi
)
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

(
  progress() { echo "$*"; }
  vm_pid=1
  kill() { return 1; }  # Stop on the first failed post-boot probe.
  trial_api() {
    jq -n --arg h "$TEST_HOST" --argjson g "$generation" '{hosts:{($h):{
      name:$h,generation:$g,state:"joined",macs:["52:54:00:12:34:52"],
      node_id:"original",address:"100.64.0.7"}}}'
  }
  timeout() {
    [[ $* == "30 ssh -n -F $tmp/vm/ssh_config -o HostName=127.0.0.1 -p 2221 pve1 "* ]] || return 1
    case "${!#}" in
      *systemd-detect-virt*) echo 11223344-5566-7788-99aa-bbccddeeff00 ;;
      *'systemctl reboot --no-block') echo sent >> "$tmp/reboots"; return 255 ;;
      *'tailscale status --json')
        [[ ${!#} == *11223344-5566-7788-99aa-bbccddeeff00* ]] || return 1
        jq -n --arg id "$device" --arg ip "$ip" \
          '{Self:{ID:$id},TailscaleIPs:[$ip],BackendState:"Running"}' ;;
      *) return 1 ;;
    esac
  }
  generation=1 device=original ip=100.64.0.7
  if reboot_replacement; then exit 1; fi
  generation=2
  if TEST_HOST=lab-92-1 reboot_replacement; then exit 1; fi
  test ! -e "$tmp/reboots"
  if device=different reboot_replacement 2>"$tmp/identity"; then exit 1; fi
  grep -Fq 'Tailscale device ID changed' "$tmp/identity"
  if ip=100.64.0.8 reboot_replacement 2>"$tmp/address"; then exit 1; fi
  grep -Fq 'Tailscale address changed' "$tmp/address"
  reboot_replacement
  test "$(wc -l < "$tmp/reboots")" = 3
)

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
