#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
image=homelab-pbs-trial:4.2.16
network=none
prefix=
config=
if [[ ${1:-} == drive ]]; then
  [[ $GITHUB_EVENT_NAME == workflow_dispatch && $GITHUB_REF == refs/heads/main && -n ${RCLONE_DRIVE_CONFIG:-} ]]
  network=bridge
  config=$RCLONE_DRIVE_CONFIG
  prefix="homelab-pbs-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT-$(openssl rand -hex 16)"
  echo "Disposable path $prefix"
fi
unset RCLONE_DRIVE_CONFIG
volume=$(docker volume create)
phase() {
  printf %s "$config" | docker run --rm --init -i --network "$network" \
    --mount "type=volume,source=$volume,target=/fixture" --mount "type=bind,source=$PWD,target=/test,readonly" \
    --tmpfs /srv/cache:size=256m "$image" "$1" "$prefix"
}
cleanup() {
  local status=$?
  if [[ -n $prefix ]] && ! phase clean; then
    echo "Cleanup incomplete for disposable Drive path $prefix" >&2
    if (( status == 0 )); then status=1; fi
  fi
  docker volume rm "$volume" >/dev/null || { if (( status == 0 )); then status=1; fi; }
  exit "$status"
}
trap cleanup EXIT
phase seed
phase recover
