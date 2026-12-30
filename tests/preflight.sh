#!/usr/bin/env bash
# Exercise the real preflight step without a vault, access token or network.
set -euo pipefail
work=$(mktemp -d)
export work
trap 'rm -rf "$work"' EXIT
tr -d '\r' < "${HOMELAB_WORKFLOWS:-.github/workflows}/preflight.yml" | sed -n '/^        run: |$/,$ {s/^          //p;}' > "$work/run"
test -s "$work/run"
ssh-keygen -q -t ed25519 -N '' -f "$work/test"
export RECOVERY_SSH_KEY
RECOVERY_SSH_KEY=$(<"$work/test.pub")
export INSTALLER_OTP=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ DISPATCH_TOKEN=fixture GITHUB_REPOSITORY=example/test

gh() {
  case "$4" in
    */workflows/deploy.yml/dispatches)
      [[ $* == *'inputs[check_dispatch]=true'* && $* == *'inputs[trial]='* && $* == *'inputs[reason]='* ]]
      echo 123 ;;
    */runs/123)
      if [[ ! -f $work/queued ]]; then
        touch "$work/queued"
        echo '{"status":"queued","display_title":"Deploy"}'
      else
        jq -n --arg title "$title" '{id:123,event:"workflow_dispatch",head_branch:"main",status:"completed",
          path:".github/workflows/deploy.yml",display_title:$title,conclusion:"skipped"}'
      fi ;;
    */runs/123/jobs*)
      jq -n --arg job "$job" 'if $job=="empty" then {total_count:0,jobs:[]}
        else {total_count:1,jobs:[{conclusion:$job}]} end' ;;
    */workflows/enrollment.yml/dispatches)
      if [[ -n ${RECEIPT:-} ]]; then
        [[ $* == *"inputs[receipt]=$RECEIPT"* ]] || exit 1
      else
        [[ $* != *'inputs[receipt]'* ]] || exit 1
      fi
      if [[ ${HOMELAB_COMMAND:-} == 0123456789ab ]]; then
        [[ $* == *'inputs[command]=0123456789ab'* ]] || exit 1
      else
        [[ $* != *'inputs[command]'* ]] || exit 1
      fi
      touch "$work/iso"
      echo 456 ;;
    *) exit 1 ;;
  esac
}
sleep() { [[ $1 == 5 ]]; }
export -f gh sleep
export title='Enrollment dispatch check'
unset RECEIPT
for job in skipped success empty bad-title; do
  rm -f "$work/queued" "$work/iso"
  if [[ $job == bad-title ]]; then title=Deploy; job=skipped; fi
  if job=$job bash -eo pipefail "$work/run" && [[ -e $work/iso ]]; then
    [[ $job == skipped && $title == 'Enrollment dispatch check' ]]
  else
    [[ -f $work/queued && ! -f $work/iso && ( $job != skipped || $title == Deploy ) ]]
  fi
done
export title='Enrollment dispatch check' job=skipped
rm -f "$work/queued" "$work/iso"
if RECEIPT=invalid bash -eo pipefail "$work/run"; then exit 1; fi
[[ ! -e $work/queued && ! -e $work/iso ]]
RECEIPT=1234567890abcdef12345678 bash -eo pipefail "$work/run" > "$work/output"
[[ -e $work/iso ]]
grep -Fq '/actions/runs/456' "$work/output"
for command in 0123456789ab 'not a command'; do
  rm -f "$work/queued" "$work/iso"
  HOMELAB_COMMAND=$command bash -eo pipefail "$work/run"
  [[ -e $work/iso ]]
done
