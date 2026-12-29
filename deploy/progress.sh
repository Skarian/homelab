#!/usr/bin/env bash
source "$repo/deploy/dns.sh"
if [[ -n ${HOMELAB_PRIVATE_LOG:-}${LIVE_TEST:-}${TRIAL:-} ]]; then
  # Never record BASH_COMMAND, xtrace or arguments. They can contain credentials.
  set -E
  trap 'printf "%s line %s exit %s pipeline [%s] host %s\n" "${BASH_SOURCE[0]##*/}" "$LINENO" "$?" "${PIPESTATUS[*]}" "${HOMELAB_NODE:-fleet}" >&2' ERR
fi
log_event() {
  if [[ -n ${HOMELAB_PRIVATE_LOG:-} ]]; then
    printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >> "$HOMELAB_PRIVATE_LOG"
    if [[ $* == *WARNING* || $* == *failed* ]]; then echo 1 > "${HOMELAB_PRIVATE_LOG%/*}/warnings"; fi
  fi
  echo "- $(date -u +%T) UTC | $*" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
}
progress() {
  printf '%s\n' "$*" > "$HOMELAB_WORKDIR/stage"
  log_event "$*"
  if [[ -n ${ROLLOUT:-} ]]; then
    jq -c --arg stage "$*" '. + {stage:$stage}' <<<"$ROLLOUT" |
      private_request --max-time 10 -H "Authorization: Bearer $DEPLOY_TOKEN" --data-binary @- "$ENROLL_URL/progress" >/dev/null ||
      log_event "Worker status update failed"
  fi
}
