#!/usr/bin/env bash
# Trusted runner only. Test resources never share the lab's enrollment store.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d)
export HOMELAB_WORKDIR=$work HOSTS_FILE=$PWD/hosts.json
export DOMAIN=${DOMAIN:-skaria.cloud}
export ENROLL_URL=https://enroll.$DOMAIN
worker=homelab-enroll tag=tag:homelab
unset TEST_HOST TF_DIR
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
      [[ -d $dir ]] || dir=$work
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
    if [[ -n ${source_pid:-} ]]; then kill "$source_pid" || true; fi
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
    if [[ -n ${LIVE_TEST:-} && -z ${GITHUB_ACTIONS:-} ]]; then bash scripts/cleanup-trial.sh "$trial" || cleanup_status=1; fi
    progress "Runner cleanup exited $cleanup_status"
  fi
  rm -rf -- "$work"
  exit "$((status != 0 ? status : cleanup_status))"
}
trap cleanup EXIT
if [[ -n ${LIVE_TEST:-} || -n ${TRIAL:-} ]]; then
  source scripts/live-test.sh
  trial=${TRIAL:-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT}
  [[ $trial =~ ^[0-9]+-[0-9]+$ ]] || exit 2
  worker=enroll-test-$trial
  tag=tag:homelab-test
  export TEST_HOST=probe-${worker#enroll-test-} ENROLL_URL=https://$worker.$DOMAIN
  export HOSTS_FILE=$work/hosts.json TF_DIR=$work/terraform
  # Derive the same trial-only credential on both runners without a shared file.
  DEPLOY_TOKEN=$(printf '%s' "$DEPLOY_TOKEN:$trial" | sha256sum | cut -d' ' -f1)
  echo "::add-mask::$DEPLOY_TOKEN"
  generation=1
  if [[ -z ${LIVE_TEST:-} ]]; then
    generation=$(trial_api hosts | jq -er --arg h "$TEST_HOST" '.hosts[$h].generation')
  fi
  jq -n --arg host "$TEST_HOST" --argjson g "$generation" '{($host): {generation: $g, guests: {probe: {app: "probe"}}, initialize_backup: true}}' > "$HOSTS_FILE"
  if [[ -z ${LIVE_TEST:-} ]]; then
    mkdir "$TF_DIR"
    cp terraform/{backend,main,provider,versions}.tf "$TF_DIR/"
    export TF_CLI_ARGS_init="-backend-config=key=testing/$TEST_HOST/terraform.tfstate"
    if [[ ${TRIAL_PASS:-} == deploy ]]; then
      export MOVE=1
      move_inventory < trial-move.json > "$HOSTS_FILE"
      generation=move
    fi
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
  USB_TOKEN=$(openssl rand -hex 32)
  export USB_TOKEN DISPATCH_TOKEN=$GH_TOKEN TRIAL=$trial
fi

cp -r enroll/src "$work/"
sed '/^\/\//d' enroll/wrangler.jsonc | jq --arg name "$worker" --arg tag "$tag" \
  --arg key "$RECOVERY_SSH_KEY" --arg hosts "$(jq -c . "$HOSTS_FILE")" '
  .name=$name | .routes[0].pattern=(env.ENROLL_URL | sub("^https://"; "")) |
  .vars += {PUBLIC_URL:env.ENROLL_URL, DOMAIN:env.DOMAIN, HOSTS:$hosts, RECOVERY_SSH_KEY:$key,
            TAILSCALE_TAG:$tag, GITHUB_REPO:env.GITHUB_REPOSITORY, TRIAL:(env.TRIAL // "")}' > "$work/wrangler.json"
jq -n --arg hash "$(printf %s "$USB_TOKEN" | sha256sum | cut -d" " -f1)" '
  {USB_TOKEN_SHA256:$hash, DEPLOY_TOKEN:env.DEPLOY_TOKEN, TAILSCALE_CLIENT_ID:env.TAILSCALE_CLIENT_ID,
   TAILSCALE_CLIENT_SECRET:env.TAILSCALE_CLIENT_SECRET, GITHUB_TOKEN:env.DISPATCH_TOKEN} |
  with_entries(select(.value != null))' > "$work/secrets.json"
progress "Publishing $worker for ${GITHUB_SHA:-local}"
publish() { wrangler deploy --config "$1" --secrets-file "$work/secrets.json"; }
publish "$work/wrangler.json"
if [[ -n ${TEST_HOST:-} ]]; then
  boot_test_host 1
  if [[ -n ${MOVE:-} ]]; then
    source_pid=$vm_pid
    move_test_host
  else
    replace_test_host
  fi
else
  progress "Deploying enrolled hosts and probe VM"
  scripts/deploy-lab.sh
fi
