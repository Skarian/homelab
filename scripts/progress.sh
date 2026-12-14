#!/usr/bin/env bash
# Shared by the runner and its deploy subprocesses. Only pass public stage labels.
log_event() {
  echo "- $(date -u +%T) UTC | $*" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
}
progress() {
  printf '%s\n' "$*" > "$HOMELAB_WORKDIR/stage"
  log_event "$*"
}
