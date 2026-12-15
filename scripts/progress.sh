#!/usr/bin/env bash
# Shared by the runner and its deploy subprocesses. Only pass public stage labels.
log_event() {
  echo "- $(date -u +%T) UTC | $*" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
}
progress() {
  printf '%s\n' "$*" > "$HOMELAB_WORKDIR/stage"
  log_event "$*"
  if [[ -n ${ROLLOUT:-} ]]; then
    jq -c --arg stage "$*" '. + {stage:$stage}' <<<"$ROLLOUT" |
      curl -fsS --max-time 10 -o /dev/null -H "Authorization: Bearer $DEPLOY_TOKEN" --data-binary @- "$ENROLL_URL/progress" ||
      log_event "Worker status update failed"
  fi
}
