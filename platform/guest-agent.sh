#!/usr/bin/env bash
# A busy guest can miss one request even after it answered a ping. Only use
# this for commands that are safe to repeat.
guest_answer() {
  local who=$1 deadline=$((SECONDS + ${GUEST_AGENT_SECONDS:-300})) answer code
  shift
  while :; do
    code=0
    answer=$("$@") || code=$?
    if (( code == 0 )) && [[ -n $answer ]]; then
      printf '%s\n' "$answer"
      return
    fi
    if (( SECONDS >= deadline )); then
      echo "The guest agent on $who kept failing to answer (exit $code)" >&2
      return 1
    fi
    echo "No answer from the guest agent on $who (exit $code). Trying again." >&2
    sleep "${GUEST_AGENT_PAUSE:-5}"
  done
}
