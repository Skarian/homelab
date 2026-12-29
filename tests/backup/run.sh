#!/usr/bin/env bash
set -Eeuo pipefail
trap 'printf "%s line %s exit %s pipeline [%s]\n" "${BASH_SOURCE[0]##*/}" "$LINENO" "$?" "${PIPESTATUS[*]}" >&2' ERR
cd "$(dirname "$0")"
image=homelab-pbs-trial:4.2.16
network=none
prefix=
config=
mode=${1:-local}
if [[ $mode == drive || $mode == clean || $mode == retry ]]; then
  [[ $GITHUB_EVENT_NAME == workflow_dispatch && $GITHUB_REF == refs/heads/main && -n ${RCLONE_DRIVE_CONFIG:-} ]] ||
    { echo 'Drive rehearsal requires manual dispatch on main and RCLONE_DRIVE_CONFIG' >&2; exit 1; }
  network=bridge
  config=$RCLONE_DRIVE_CONFIG
  base=homelab-pbs-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT
  if [[ $mode == drive && ${2:-} == live-recover ]]; then
    prefix=$(<"${3:?}/prefix")
    [[ $prefix =~ ^$base-[0-9a-f]{32}$ ]]
  elif [[ $mode == drive ]]; then
    prefix=$base-$(openssl rand -hex 16)
  elif [[ $mode == retry ]]; then
    prefix=${PBS_PREVIOUS:?}
    [[ $prefix =~ ^homelab-pbs-[0-9]+-[0-9]+-[0-9a-f]{32}$ ]]
    mode=clean
  else
    prefix=${PBS_TRIAL:?}
    [[ $prefix =~ ^$base-[0-9a-f]{32}$ ]]
  fi
  if [[ $mode == clean ]]; then echo "Disposable path $prefix"; fi
elif [[ $mode != local ]]; then
  exit 2
fi
unset RCLONE_DRIVE_CONFIG
volume=$(docker volume create)
server=
tunnel=
options=()
phase() {
  local extra=()
  if [[ ${STAGING_DIR:-} ]]; then
    [[ $mode == local && ${STAGING_LOCAL:-} == true || $mode == drive || $mode == clean ]]
    if [[ $mode != local ]]; then
      [[ -n ${STAGING_DRIVE_CLIENT_ID:?} && -n ${STAGING_ACCOUNT:?} && -n ${DENIED_FILE:?} ]]
      extra+=(--env STAGING_CHECK=true --env STAGING_DRIVE_CLIENT_ID --env STAGING_ACCOUNT --env DENIED_FILE)
    fi
    if [[ $1 == recover && ${2:-} == vm ]]; then
      extra+=(--mount "type=bind,source=$STAGING_DIR,target=/run/staging,readonly")
    fi
  fi
  if [[ $mode == drive && $1 == seed ]]; then
    echo "PBS_TRIAL=$prefix" >> "$GITHUB_ENV"
    echo "Disposable path $prefix"
  fi
  # PBS appends the resolver search domain to its certificate CN (64 bytes max).
  # Even --network none can inherit the runner's DNS suffix.
  printf %s "$config" | docker run --rm --init -i --network "$network" --dns-search . \
    "${options[@]}" "${extra[@]}" \
    --label "homelab.pbs=$prefix" \
    --mount "type=volume,source=$volume,target=/fixture" --mount "type=bind,source=$PWD,target=/test,readonly" \
    --tmpfs /srv/cache:size=256m "$image" "$1" "$prefix" "${2:-}"
}
cleanup() {
  local status=$? cleanup_status=0
  if [[ $tunnel ]]; then
    ssh -F "$HOMELAB_SSH_CONFIG" -S "$tunnel" -O exit pve1 ||
      { cleanup_status=$?; echo "Closing the PBS tunnel failed (exit $cleanup_status)" >&2; }
  fi
  # docker stop can return while the background docker run --rm still
  # holds the fixture volume. Reap it before releasing that volume.
  if [[ $server ]]; then
    if docker stop "$server" >/dev/null; then
      wait "$pid" || echo "Background PBS process exited $? during cleanup" >&2
    else
      cleanup_status=$?
      echo "Stopping the PBS container failed (exit $cleanup_status)" >&2
    fi
  fi
  docker volume rm "$volume" >/dev/null || { cleanup_status=$?; echo "Removing the fixture volume failed (exit $cleanup_status)" >&2; }
  exit "$((status ? status : cleanup_status))"
}
trap cleanup EXIT
if [[ $mode == clean ]]; then
  running=$(docker ps -q --filter "label=homelab.pbs=$prefix")
  while read -r id; do
    if [[ -n $id ]]; then docker stop "$id"; fi
  done <<< "$running"
  phase clean
  exit
fi
if [[ ${2:-} == vm ]]; then
  # Publish PBS only to the runner. Forward it over the verified PVE SSH session.
  network=bridge
  source vm.sh
  exit
fi
if [[ ${2:-} == live-seed || ${2:-} == live-recover ]]; then
  [[ $mode == drive && $LIVE_TEST == 1 && $TEST_HOST == lab-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT ]]
  work=${3:?}
  repo=$(cd ../.. && pwd)
  export HOMELAB_WORKDIR=$work HOMELAB_SSH_CONFIG=$work/ssh_config
  export ANSIBLE_CONFIG=$repo/proxmox/ansible.cfg ANSIBLE_SSH_ARGS="-F $HOMELAB_SSH_CONFIG"
  source pve.sh
  source ../live/backup.sh
  if [[ $2 == live-seed ]]; then
    trial_seed
  else
    trial_recover
    node pvesm remove trial-first
    finish
  fi
  exit
fi
if [[ $mode == local ]]; then phase check-cleanup; fi
phase seed
phase recover
