#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d /tmp/homelab-XXXXXXXXXX)
handoff=false
export HOMELAB_WORKDIR=$work
DOMAIN=${DOMAIN:-$(<config/domain)}
export DOMAIN
unset TEST_HOST TF_DIR seed
wrangler() { enroll/node_modules/.bin/wrangler "$@"; }
source deploy/progress.sh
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
    cleanup_trial "$status" || cleanup_status=$?
  fi
  if [[ ${handoff:-} != true || $status != 0 ]]; then rm -rf -- "$work"; fi
  exit "$((status != 0 ? status : cleanup_status))"
}
trap cleanup EXIT

publish() { wrangler deploy --config "$1" --secrets-file "$work/secrets.json"; }
publish_enrollment() {
  jq -se -f config/validate-hosts.jq "$HOSTS_FILE" >/dev/null
  cp -r enroll/src "$work/"
  ln -s "$PWD/enroll/node_modules" "$work/node_modules"
  jq --arg name "$worker" --arg tag "$tag" \
    --arg key "$RECOVERY_SSH_KEY" --arg hosts "$(jq -c 'map_values({generation,replace_generation,network,alias})' "$HOSTS_FILE")" '
    .name=$name | .routes=[{pattern:(env.ENROLL_URL | sub("^https://"; "")), custom_domain:true}] |
    .triggers.crons = (if env.OPERATIONS_TOKEN then ["*/5 * * * *"] else [] end) |
    (if env.ALERT_TO then .send_email = [{name:"MAIL",destination_address:env.ALERT_TO}] else . end) |
    .vars += {MONITORING:(env.LAB_MONITORING // "false"), PUBLIC_URL:env.ENROLL_URL, DOMAIN:env.DOMAIN, HOSTS:$hosts, RECOVERY_SSH_KEY:$key,
              TAILSCALE_TAG:$tag, WORKER_COMMIT:(env.GITHUB_SHA // ""), GITHUB_REPO:env.GITHUB_REPOSITORY, TRIAL:(env.TRIAL // "")}' enroll/wrangler.jsonc > "$work/wrangler.json"
  INSTALL_TOTP=${seed:?} jq -ne --slurpfile declared "$HOSTS_FILE" --slurpfile roots "${RECOVERY_HASHES:?}" '
    if ($roots | length) != 1 or ($roots[0] | map_values(.generation)) != ($declared[0] | map_values(.generation))
      then error("Check recovery login generations") else . end |
    {INSTALL_TOTP:env.INSTALL_TOTP, ROOT_HASHES:($roots[0] | tojson),
     OPERATIONS_TOKEN:env.OPERATIONS_TOKEN, ALERT_TO:env.ALERT_TO,
     DEPLOY_TOKEN:env.DEPLOY_TOKEN, TAILSCALE_CLIENT_ID:env.TAILSCALE_CLIENT_ID,
     TAILSCALE_CLIENT_SECRET:env.TAILSCALE_CLIENT_SECRET, GITHUB_TOKEN:env.DISPATCH_TOKEN} |
    with_entries(select(.value != null and .value != ""))' > "$work/secrets.json"
  progress "Publishing $worker for ${GITHUB_SHA:-local}"
  publish "$work/wrangler.json"
}

if [[ -n ${LIVE_TEST:-} || -n ${TRIAL:-} ]]; then
  unset OPERATIONS_TOKEN ALERT_TO LAB_MONITORING RECOVERY_HASHES LAB_PLATFORM LAB_VM_BACKUP BACKUP_SETUP LAB_DASHBOARDS LAB_SSO
  source tests/live/run.sh
  exit 0
fi

export HOSTS_FILE=$PWD/hosts.json ENROLL_URL=https://enroll.$DOMAIN
if [[ ${LAB_MONITORING:-} == true ]]; then
  : "${OPERATIONS_TOKEN:?missing monitoring credential}" "${ALERT_TO:?missing email destination}"
else
  unset OPERATIONS_TOKEN ALERT_TO
fi
(shopt -s nullglob; jq -se -f config/validate-hosts.jq --args terraform/hosts/*.tf < "$HOSTS_FILE" >/dev/null)
worker=homelab-enroll tag=tag:homelab
[[ ${INSTALLER_OTP:-} =~ ^(otpauth://totp/[^?]*[?]secret=)?([A-Za-z2-7]{32})$ ]] || {
  echo 'Expected a 32-character Base32 installer seed or its default TOTP URI' >&2
  exit 1
}
seed=${BASH_REMATCH[2]}
unset INSTALLER_OTP
if [[ ${GITHUB_EVENT_NAME:-} == push ]] &&
   bash deploy/changed-targets.sh "${PUSH_BASE:-}" >/dev/null &&
   previous=$(curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/hosts" | jq -er '.worker_commit') &&
   bash deploy/changed-targets.sh "$previous" >/dev/null; then
  progress "Keeping enrollment Worker at $previous for VM or service changes"
else
  publish_enrollment
fi
unset seed OPERATIONS_TOKEN ALERT_TO
progress "Deploying enrolled hosts"
deploy/hosts.sh
if [[ ( ${LAB_PLATFORM:-} == true || ${LAB_VM_BACKUP:-} == true || ${LAB_DASHBOARDS:-} == true ) && -n ${GITHUB_OUTPUT:-} ]] &&
   compgen -G "$work/nodes/*/platform/guest-ssh-config" >/dev/null; then
  # Only the following trusted step has the vault writer. Its always() cleanup owns the directory.
  echo "platform_work=$work" >> "$GITHUB_OUTPUT"
  handoff=true
elif [[ ${LAB_PLATFORM:-} == true || ${LAB_VM_BACKUP:-} == true || ${LAB_DASHBOARDS:-} == true ]]; then
  log_event "No running platform VMs in this rollout. Registration waits for the next full Deploy."
  if [[ ${LAB_VM_BACKUP:-} == true && -s $work/hosts.tsv && ! -s $work/scoped ]]; then
    echo "A full rollout with VM backups enabled needs the backup VM" >&2
    exit 1
  fi
fi
