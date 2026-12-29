#!/usr/bin/env bash
# One temporary service advertisement. No public listener or DNS writer.
set -euo pipefail

expiry() {
  local now=$1 minutes=$2 ceiling=$3
  [[ $minutes =~ ^[1-9][0-9]{0,2}$ && $minutes -le 300 && $ceiling =~ ^[1-9][0-9]+$ ]] || return 1
  local end=$((now + minutes * 60))
  if (( end > ceiling )); then end=$ceiling; fi
  (( end - now >= 60 )) || return 1
  echo "$end"
}

if [[ ${BASH_SOURCE[0]} != "$0" ]]; then return; fi
server=${1:?}
[[ $server =~ ^homelab-pbs-recover-[0-9a-f]{16}$ ]] || { echo 'Unexpected recovery container name' >&2; exit 1; }
docker exec "$server" bash /test/staging/login.sh verify
if [[ ${STAGING_LOCAL:-} == true ]]; then
  [[ $(<"$STAGING_DIR/host") == backup.staging.lab.invalid ]] || { echo 'Unexpected local staging domain' >&2; exit 1; }
  echo 'Local-only login verified. No advertisement.'
  exit
fi

host=$(<"$STAGING_DIR/host")
[[ $host == "backup.staging.${STAGING_DOMAIN:?}" && $host != *.invalid ]] ||
  { echo 'The verified hostname differs from the configured staging domain' >&2; exit 1; }
[[ $STAGING_REVISION =~ ^[a-f0-9]{40}$ && $STAGING_REVISION == "$(git rev-parse HEAD)" ]] ||
  { echo 'The staging checkout differs from the requested commit' >&2; exit 1; }
port=$(docker port "$server" 8007/tcp)
[[ $port =~ ^127\.0\.0\.1:([0-9]+)$ ]] || { echo 'PBS must listen only on runner loopback' >&2; exit 1; }
free -h
df -h "$RUNNER_TEMP"
awk '/^MemAvailable:/{ok=$2>=1024*1024} END{exit !ok}' /proc/meminfo ||
  { echo 'Could not confirm 1 GiB available RAM for staging' >&2; exit 1; }
df -Pk "$RUNNER_TEMP" | awk 'NR==2{ok=$4>=2*1024*1024} END{exit !ok}' ||
  { echo 'Could not confirm 2 GiB free disk for staging' >&2; exit 1; }
expected=$(getent ahostsv4 "$host" | awk '{print $1}' | sort -u) ||
  { echo 'Could not resolve the staging hostname' >&2; exit 1; }
[[ $expected == "${STAGING_VIP:?}" ]] || { echo 'Staging DNS must return only STAGING_VIP' >&2; exit 1; }
sudo -n tailscale status --json | jq -e '
  .BackendState=="Running" and .Self.Online and .Self.Tags==["tag:backup-staging"]' >/dev/null ||
  { echo 'The runner must be online with only tag:backup-staging' >&2; exit 1; }
service=svc:backup-staging
approved() {
  # Serve can return success while this particular host still needs approval.
  sudo -n tailscale status --json | jq -e --arg svc "$service" --arg vip "$STAGING_VIP" '
    .BackendState == "Running" and .Self.Online and .Self.Tags == ["tag:backup-staging"] and
    any(.Self.CapMap["service-host"][]?; (.[$svc] // []) | index($vip) != null)' >/dev/null
}
close() {
  local status=$?
  sudo -n tailscale serve clear "$service" || {
    echo "Staging withdrawal failed after session exit $status" >&2
    exit "$((status ? status : 1))"
  }
  echo 'Withdrew staging service'
}
until_time=$(expiry "$(date +%s)" "$STAGING_MINUTES" "$STAGING_DEADLINE") ||
  { echo 'Too little session time remains before cleanup' >&2; exit 1; }
trap close EXIT
sudo -n tailscale serve --bg --service="$service" --tcp=443 "tcp://$port"
for attempt in {1..20}; do
  if approved; then break; fi
  if (( attempt == 20 )); then
    echo 'Staging host did not receive the expected service IP from Tailscale' >&2
    exit 1
  fi
  sleep 2
done
(( until_time > $(date +%s) )) || { echo 'Session expired while waiting for service approval' >&2; exit 1; }
{
  echo "Staging UI https://$host"
  echo "Tested commit $STAGING_REVISION"
  echo "Session ends $(date -u -d "@$until_time" '+%Y-%m-%d %H:%M UTC')"
  echo 'Use the staging vault login. Cancel this run to stop early.'
} | tee -a "$GITHUB_STEP_SUMMARY"
while (( (left = until_time - $(date +%s)) > 0 )); do
  approved || { echo 'Lost the staging runner tag, connection or service approval' >&2; exit 1; }
  docker exec "$server" test -e /tmp/ready || { echo 'The recovery container is no longer ready' >&2; exit 1; }
  sleep "$((left < 60 ? left : 60))"
done
