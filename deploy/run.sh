#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
repo=$PWD
work=$(mktemp -d /tmp/homelab-XXXXXXXXXX)
handoff=false
export HOMELAB_WORKDIR=$work
DOMAIN=${DOMAIN:-$(<config/domain)}
export DOMAIN
unset TEST_HOST TF_DIR seed
if [[ ${HOMELAB_REPORT_ERRORS:-} == true && -z ${LIVE_TEST:-}${TRIAL:-} ]]; then
  # Do not echo private provider failures into public workflow logs.
  export HOMELAB_PRIVATE_LOG=$work/deploy.log
  # Ansible puts task failures on stdout. Its own log respects no_log and
  # preserves failed task context without collecting a Terraform plan.
  export ANSIBLE_LOG_PATH=$work/ansible.log
  exec {public_stderr}>&2 2>>"$HOMELAB_PRIVATE_LOG"
fi
wrangler() { enroll/node_modules/.bin/wrangler "$@"; }
source deploy/progress.sh
evidence() {
  local key="homelab-recovery/diagnostics/${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}/${1##*/}"
  log_event "Saving private diagnostics to $key"
  python3 -B deploy/diagnostics.py redact < "$1" > "$1.clean" &&
    wrangler r2 object put "$key" --file "$1.clean" --remote || { log_event "Failed to save $key"; return 1; }
}
cleanup() {
  local status=$? cleanup_status=0
  set +e
  trap - ERR
  if [[ -n ${HOMELAB_PRIVATE_LOG:-} ]]; then
    exec 2>&"$public_stderr"
    printf 'Deploy exited %s at %s\n' "$status" "$(cat "$work/stage")" >> "$HOMELAB_PRIVATE_LOG"
    if [[ -s $work/ansible.log ]]; then cat "$work/ansible.log" >> "$HOMELAB_PRIVATE_LOG"; fi
    if (( status != 0 )) || [[ -s $work/warnings ]]; then
      python3 -B deploy/diagnostics.py shell < "$HOMELAB_PRIVATE_LOG" ||
        log_event "Worker delivery failed. Check the private recovery bucket for this attempt."
    fi
  fi
  log_event "Deployment exited $status at $(cat "$work/stage")"
  if (( status != 0 )); then
    [[ ! -s $work/hosts.tsv ]] || while read -r host _; do
      dir=$work/nodes/$host
      [[ -z ${TEST_HOST:-} ]] || dir=$work
      if [[ -s $dir/ssh_config && -s $dir/known_hosts ]]; then
        echo "$host" >> "$work/nodes.log"
        timeout 60 ssh -n -F "$dir/ssh_config" -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$dir/known_hosts" "$host" \
          'systemctl --failed --no-pager; pvesm status; qm list; journalctl -b -u homelab-enroll -u homelab-storage -u homelab-report -u homelab-vm-backup -n 120 --no-pager' >> "$work/nodes.log" 2>&1
      fi
    done < "$work/hosts.tsv"
    for file in "$work"/{enrollment,nodes}.log; do
      if [[ -s $file ]]; then evidence "$file"; fi
    done
  fi
  # A successful deployment keeps its log too. A failed upload cannot undo it.
  if [[ -n ${HOMELAB_PRIVATE_LOG:-} ]]; then evidence "$HOMELAB_PRIVATE_LOG"; fi
  if [[ -n ${TEST_HOST:-} ]]; then
    cleanup_trial "$status" || cleanup_status=$?
  fi
  if [[ ${handoff:-} != true || $status != 0 ]]; then rm -rf -- "$work"; fi
  exit "$((status != 0 ? status : cleanup_status))"
}
trap cleanup EXIT
progress "Preparing ${GITHUB_SHA:-local}"

publish() { wrangler deploy --config "$1" --secrets-file "$work/secrets.json"; }
publish_enrollment() {
  jq -se -f config/validate-hosts.jq "$HOSTS_FILE" >/dev/null
  cp -r enroll/src "$work/"
  ln -s "$PWD/enroll/node_modules" "$work/node_modules"
  jq --arg name "$worker" --arg tag "$tag" \
    --arg key "$RECOVERY_SSH_KEY" --arg hosts "$(jq -c 'map_values({generation,replace_generation,network,alias})' "$HOSTS_FILE")" '
    del(.vars.FAKE_GITHUB, .vars.FAKE_TAILSCALE) |
    .name=$name | .routes=[{pattern:(env.ENROLL_URL | sub("^https://"; "")), custom_domain:true}] |
    .triggers.crons = (if env.LAB_MONITORING == "true" then ["*/5 * * * *"] else [] end) |
    (if env.ALERT_TO then .send_email = [{name:"MAIL",destination_address:env.ALERT_TO}] else . end) |
    .vars += {MONITORING:(env.LAB_MONITORING // "false"), PUBLIC_URL:env.ENROLL_URL, DOMAIN:env.DOMAIN, HOSTS:$hosts, RECOVERY_SSH_KEY:$key,
              TAILSCALE_TAG:$tag, WORKER_COMMIT:(env.GITHUB_SHA // ""), GITHUB_REPO:env.GITHUB_REPOSITORY, TRIAL:(env.TRIAL // "")}' enroll/wrangler.jsonc > "$work/wrangler.json"
  INSTALL_TOTP=${seed:?} jq -ne --slurpfile declared "$HOSTS_FILE" --slurpfile roots "${RECOVERY_HASHES:?}" '
    if ($roots | length) != 1 or ($roots[0] | map_values(.generation)) != ($declared[0] | map_values(.generation))
      then error("Check recovery login generations") else . end |
    {INSTALL_TOTP:env.INSTALL_TOTP, ROOT_HASHES:($roots[0] | map_values(del(.previous)) | tojson),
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

unset RCLONE_DRIVE_CONFIG
export HOSTS_FILE=$PWD/hosts.json ENROLL_URL=https://enroll.$DOMAIN
: "${OPERATIONS_TOKEN:?missing operations credential}"
if [[ ${LAB_MONITORING:-} == true ]]; then : "${ALERT_TO:?missing email destination}"; else unset ALERT_TO; fi
(shopt -s nullglob; jq -se -f config/validate-hosts.jq --args terraform/hosts/*.tf < "$HOSTS_FILE" >/dev/null)
worker=homelab-enroll tag=tag:homelab
[[ ${INSTALLER_OTP:-} =~ ^(otpauth://totp/[^?]*[?]secret=)?([A-Za-z2-7]{32})$ ]] || {
  echo 'Expected a 32-character Base32 installer seed or its default TOTP URI' >&2
  exit 1
}
seed=${BASH_REMATCH[2]}
unset INSTALLER_OTP
records=
if [[ -z ${FIRST_DEPLOYMENT:-} ]]; then
  # A rerun keeps its original commit. Never put it over newer verified code.
  if records=$(worker_request "$ENROLL_URL/hosts") && jq -e 'type == "object"' <<<"$records" >/dev/null 2>&1; then
    head=$(git rev-parse HEAD)
    while read -r newer; do
      if [[ $newer != "$head" ]] && git merge-base --is-ancestor "$head" "$newer" 2>/dev/null; then
        progress "Refusing to replace ${newer:0:12} with the older ${head:0:12}. Start a new Deploy from main, or revert in a new commit."
        exit 1
      fi
    done < <(jq -r '[.worker_commit, (.hosts[]? | .verified_commit?)] | unique[] |
      select(type == "string" and test("^[0-9a-f]{40}$"))' <<<"$records")
  elif [[ ${GITHUB_RUN_ATTEMPT:-1} != 1 ]]; then
    progress "Cannot confirm that this rerun is still current. Start a new Deploy from main instead."
    exit 1
  fi
fi
if [[ ${GITHUB_EVENT_NAME:-} == push ]] &&
   bash deploy/changed-targets.sh "${PUSH_BASE:-}" >/dev/null &&
   previous=$(jq -er '.worker_commit' <<<"$records" 2>/dev/null) &&
   bash deploy/changed-targets.sh "$previous" >/dev/null; then
  progress "Keeping enrollment Worker at $previous for VM or tunnel changes"
else
  publish_enrollment
fi
unset seed OPERATIONS_TOKEN ALERT_TO
if [[ -n ${FIRST_DEPLOYMENT:-} ]]; then
  progress "Published the enrollment Worker. Waiting for the first host."
  exit 0
fi
progress "Deploying enrolled hosts"
deploy/hosts.sh
if [[ -n ${GITHUB_OUTPUT:-} && -s $work/hosts.tsv ]]; then
  # Only the following trusted steps have the vault writer. Their always() cleanup owns the directory.
  echo "platform_work=$work" >> "$GITHUB_OUTPUT"
  handoff=true
fi
if [[ ${LAB_PLATFORM:-} == true || ${LAB_VM_BACKUP:-} == true || ${LAB_DASHBOARDS:-} == true ]]; then
  platform=true
  if ! compgen -G "$work/nodes/*/platform/guest-ssh-config" >/dev/null; then
    log_event "No running platform VMs in this rollout. Registration waits for the next full Deploy."
    # Commissioning refuses these after every host has its read-only login.
    [[ -n ${CREDENTIAL_ROTATION:-} || ( ${LAB_VM_BACKUP:-} == true && ! -s $work/scoped ) ]] || platform=false
  fi
  if [[ ${handoff} == true && $platform == true ]]; then echo "platform=true" >> "$GITHUB_OUTPUT"; fi
fi
