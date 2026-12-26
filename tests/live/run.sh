#!/usr/bin/env bash
source tests/live/replacement.sh

cleanup_trial() {
  local status=$1 cleanup_status=0
  if (( status != 0 )) && [[ -n ${LIVE_TEST:-} ]]; then
    log_event "Check the marked Drive cleanup and testing/$TEST_HOST/terraform.tfstate if the trial failed"
  fi
  if [[ -n ${vm_pid:-} ]]; then
    kill "$vm_pid" 2>/dev/null || true
    wait "$vm_pid" || progress "QEMU exited $? (shutdown requested during cleanup)"
  fi
  if [[ -f $work/test-exports ]]; then
    while read -r key; do
      progress "Removing R2 export $key"
      wrangler r2 object delete "$key" --remote || cleanup_status=1
    done < "$work/test-exports"
  fi
  if [[ -n ${LIVE_TEST:-} && -z ${GITHUB_ACTIONS:-} ]]; then bash tests/live/cleanup.sh "$trial" || cleanup_status=1; fi
  progress "Runner cleanup exited $cleanup_status"
  return "$cleanup_status"
}

trial=${TRIAL:-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT}
[[ $trial =~ ^[0-9]+-[0-9]+$ ]] || exit 2
worker=enroll-test-$trial
tag=tag:homelab-test
export TEST_HOST=lab-$trial ENROLL_URL=https://$worker.$DOMAIN
export HOSTS_FILE=$work/hosts.json TF_DIR=$work/terraform
DEPLOY_TOKEN=$(printf '%s' "$DEPLOY_TOKEN:$trial" | sha256sum | cut -d' ' -f1)
echo "::add-mask::$DEPLOY_TOKEN"
generation=1
if [[ -z ${LIVE_TEST:-} ]]; then
  unset RCLONE_DRIVE_CONFIG
  generation=$(trial_api hosts | jq -er --arg h "$TEST_HOST" '.hosts[$h].generation')
fi
[[ $generation == 1 || $generation == 2 ]]
jq -n --arg host "$TEST_HOST" --argjson g "$generation" '{($host): {generation: $g}}' > "$HOSTS_FILE"
if [[ -z ${LIVE_TEST:-} ]]; then
  mkdir "$TF_DIR"
  cp terraform/*.tf terraform/.terraform.lock.hcl "$TF_DIR/"
  cp tests/live/delphi.tf "$TF_DIR/"
  # Wait for the private bridge and, on replacement, the encrypted restore.
  # A failed restore must not fall through to creating a fresh VM.
  ready="homelab-recovery/$TEST_HOST/ready-$generation.json"
  deadline=$((SECONDS+3600))
  until wrangler r2 object get "$ready" --file "$work/ready.json" --remote >/dev/null 2>&1; do
    (( SECONDS < deadline )) || { echo 'Timed out waiting for recovery' >&2; exit 1; }
    sleep 15
  done
  export TF_VAR_owner_key TF_VAR_node_name=$TEST_HOST
  TF_VAR_owner_key=$(jq -er --arg host "$TEST_HOST" --argjson g "$generation" '
    select(.host==$host and .generation==$g) | .key | select(startswith("ssh-ed25519 "))' "$work/ready.json")
  if [[ $generation == 1 ]]; then export LAB_VM_BACKUP=true; else export RESTORED_TRIAL=1; fi
  export TF_CLI_ARGS_init="-backend-config=key=testing/$TEST_HOST/terraform.tfstate"
  progress "Deploying $TEST_HOST from the enrollment callback"
  if [[ ${TRIAL_PASS:-} == interrupt ]]; then
    deploy/hosts.sh && exit 1
    test "$?" = 75
    exit 0
  fi
  deploy/hosts.sh
  unset TRIAL_PASS
  verify_test_guest "$generation"
  exit 0
fi
drive_config=${RCLONE_DRIVE_CONFIG:?}
unset RCLONE_DRIVE_CONFIG
mkdir "$work/vm"
ssh-keygen -q -t ed25519 -N '' -f "$work/vm/owner"
ssh-keygen -q -t ed25519 -N '' -f "$work/recovery"
RECOVERY_SSH_KEY=$(cat "$work/recovery.pub")
seed=$(openssl rand 20 | base32)
echo "::add-mask::$seed"
export DISPATCH_TOKEN=$GH_TOKEN TRIAL=$trial
trial_login() {
  local g=$1
  openssl rand -hex 16 > "$work/root-$g"
  openssl passwd -6 -stdin < "$work/root-$g" | jq -R --arg name "$TEST_HOST" --argjson g "$g" \
    '{($name): {generation: $g, hash: .}}' > "$work/logins.json"
}
RECOVERY_HASHES=$work/logins.json
trial_login 1
publish_enrollment
boot_test_host 1
progress "Backing up the enrolled VM through a disposable PBS gateway"
printf '%s' "$DEPLOY_TOKEN:vm-backup:$TEST_HOST:1" | sha256sum |
  jq -R --arg url "$ENROLL_URL/backup/$TEST_HOST" '{url:$url, token:split(" ")[0]}' > "$work/vm/report.json"
RCLONE_DRIVE_CONFIG=$drive_config bash tests/backup/run.sh drive live-seed "$work/vm"
trial_api hosts | jq -e --arg host "$TEST_HOST" '
  .hosts[$host].backup | .kind == "vm" and .lastSuccess and .failed == false'
replace_test_host
