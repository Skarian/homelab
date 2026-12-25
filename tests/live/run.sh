#!/usr/bin/env bash
export HOMELAB_SERVICES=$PWD/tests/services
source tests/live/replacement.sh

cleanup_trial() {
  local status=$1 cleanup_status=0
  if (( status != 0 )) && [[ -n ${LIVE_TEST:-} ]]; then
    log_event "Inspect gdrive:$TEST_HOST/{probe,compose} and testing/$TEST_HOST/terraform.tfstate before removing failed trial data"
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
export TEST_HOST=probe-${worker#enroll-test-} ENROLL_URL=https://$worker.$DOMAIN
export HOSTS_FILE=$work/hosts.json TF_DIR=$work/terraform
DEPLOY_TOKEN=$(printf '%s' "$DEPLOY_TOKEN:$trial" | sha256sum | cut -d' ' -f1)
echo "::add-mask::$DEPLOY_TOKEN"
generation=1
if [[ -z ${LIVE_TEST:-} ]]; then
  generation=$(trial_api hosts | jq -er --arg h "$TEST_HOST" '.hosts[$h].generation')
fi
jq -n --arg host "$TEST_HOST" --argjson g "$generation" '{($host): {generation: $g, initialize_backup: true,
  guests: {probe: {app: "probe"}, web: {cores: 1, memory_mb: 1024, app: (if $g == 1 then "web" else null end)}}}}' > "$HOSTS_FILE"
if [[ -z ${LIVE_TEST:-} ]]; then
  mkdir "$TF_DIR"
  cp terraform/*.tf terraform/.terraform.lock.hcl "$TF_DIR/"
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
replace_test_host
