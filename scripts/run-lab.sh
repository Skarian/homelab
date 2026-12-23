#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d)
export HOMELAB_WORKDIR=$work HOSTS_FILE=$PWD/hosts.json
export DOMAIN=${DOMAIN:-skaria.cloud}
export ENROLL_URL=https://enroll.$DOMAIN
worker=homelab-enroll tag=tag:homelab
unset TEST_HOST TF_DIR seed usb_hash
wrangler() { enroll/node_modules/.bin/wrangler "$@"; }
source scripts/progress.sh
progress "Preparing ${GITHUB_SHA:-local}"
evidence() {
  local key="homelab-recovery/diagnostics/${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}/${1##*/}"
  log_event "Saving private diagnostics to $key"
  wrangler r2 object put "$key" --file "$1" --remote || { log_event "Failed to save $key"; return 1; }
}
cleanup() {
  local status=$? cleanup_status=0
  set +e
  log_event "Deployment exited $status at $(cat "$work/stage")"
  if (( status != 0 )); then
    [[ ! -s $work/hosts.tsv ]] || while read -r host _; do
      dir=$work/nodes/$host
      [[ -z ${TEST_HOST:-} ]] || dir=$work
      if [[ -s $dir/guest-ssh-config ]] && grep -Fxq 'Host probe' "$dir/guest-ssh-config"; then
        ssh -n -F "$dir/guest-ssh-config" -o BatchMode=yes probe \
          'sudo journalctl -b -u homelab-probe -u homelab-backup -n 80 --no-pager' >> "$work/guest.log"
      fi
      if [[ -s $dir/ssh_config && -s $dir/known_hosts ]]; then
        echo "$host" >> "$work/nodes.log"
        ssh -n -F "$dir/ssh_config" -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$dir/known_hosts" "$host" \
          'systemctl --failed --no-pager; pvesm status; qm list; journalctl -b -u homelab-enroll -n 40 --no-pager' >> "$work/nodes.log"
      fi
    done < "$work/hosts.tsv"
    for file in "$work"/{enrollment,guest,nodes}.log; do
      if [[ -s $file ]]; then evidence "$file"; fi
    done
  fi
  if [[ -n ${TEST_HOST:-} ]]; then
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
  fi
  rm -rf -- "$work"
  exit "$((status != 0 ? status : cleanup_status))"
}
trap cleanup EXIT
if [[ -n ${LIVE_TEST:-} || -n ${TRIAL:-} ]]; then
  source tests/live/replacement.sh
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
      scripts/deploy-lab.sh && exit 1
      test "$?" = 75
      exit 0
    fi
    scripts/deploy-lab.sh
    unset TRIAL_PASS
    verify_test_guest "$generation"
    exit 0
  fi
  ssh-keygen -q -t ed25519 -N '' -f "$work/recovery"
  RECOVERY_SSH_KEY=$(cat "$work/recovery.pub")
  seed=$(openssl rand 20 | base32)
  echo "::add-mask::$seed"
  export DISPATCH_TOKEN=$GH_TOKEN TRIAL=$trial
else
  usb_hash=$(printf %s "${USB_TOKEN:?}" | sha256sum | cut -d' ' -f1)
fi

jq -se -f config/validate-hosts.jq "$HOSTS_FILE" >/dev/null
cp -r enroll/src "$work/"
ln -s "$PWD/enroll/node_modules" "$work/node_modules"
jq --arg name "$worker" --arg tag "$tag" \
  --arg key "$RECOVERY_SSH_KEY" --arg hosts "$(jq -c 'map_values({generation,replace_generation,network,alias})' "$HOSTS_FILE")" '
  .name=$name | .routes=[{pattern:(env.ENROLL_URL | sub("^https://"; "")), custom_domain:true}] |
  .vars += {PUBLIC_URL:env.ENROLL_URL, DOMAIN:env.DOMAIN, HOSTS:$hosts, RECOVERY_SSH_KEY:$key,
            TAILSCALE_TAG:$tag, GITHUB_REPO:env.GITHUB_REPOSITORY, TRIAL:(env.TRIAL // "")}' enroll/wrangler.jsonc > "$work/wrangler.json"
INSTALL_TOTP=${seed:-} USB_TOKEN_SHA256=${usb_hash:-} jq -n '
  {USB_TOKEN_SHA256:env.USB_TOKEN_SHA256, INSTALL_TOTP:env.INSTALL_TOTP,
   DEPLOY_TOKEN:env.DEPLOY_TOKEN, TAILSCALE_CLIENT_ID:env.TAILSCALE_CLIENT_ID,
   TAILSCALE_CLIENT_SECRET:env.TAILSCALE_CLIENT_SECRET, GITHUB_TOKEN:env.DISPATCH_TOKEN} |
  with_entries(select(.value != null and .value != ""))' > "$work/secrets.json"
progress "Publishing $worker for ${GITHUB_SHA:-local}"
publish() { wrangler deploy --config "$1" --secrets-file "$work/secrets.json"; }
publish "$work/wrangler.json"
if [[ -n ${TEST_HOST:-} ]]; then
  boot_test_host 1
  replace_test_host
else
  progress "Deploying enrolled hosts and probe VM"
  scripts/deploy-lab.sh
fi
