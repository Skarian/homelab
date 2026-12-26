#!/usr/bin/env bash
# No network, credentials or real tailnet in this test.
set -euo pipefail
[[ -e /.dockerenv && $PWD == /fixture ]]
source /test/staging/session.sh
[[ $(expiry 1000 300 20000) == 19000 && $(expiry 1000 300 18000) == 18000 ]]
for duration in -1 0 301 1.5 1e3; do
  if expiry 1000 "$duration" 18000; then exit 1; fi
done
if expiry 1000 300 1059; then exit 1; fi

export STAGING_ACCOUNT=example-user DENIED_FILE=unreadable-object RCLONE_CONFIG=/tmp/rclone.conf
rclone() {
  if [[ $1 == about ]]; then return; fi
  if [[ $* != "config dump" ]]; then command rclone "$@"; return; fi
  jq -n --arg scope "${SCOPE:-drive.file}" '{gdrive:{type:"drive", scope:$scope, client_secret:"dummy",
    client_id:"fixture.apps.googleusercontent.com", token:({access_token:"test-value"}|tojson)}}'
}
curl() {
  grep -Fxq 'Authorization: Bearer test-value'
  case $* in
    *v3/about*) echo '{"user":{"permissionId":"example-user"}}' ;;
    *v3/files/unreadable-object*) echo "${DENIED_STATUS:-404}" ;;
    *) exit 2 ;;
  esac
}
export -f rclone curl
bash /test/staging/storage.sh
if SCOPE=drive bash /test/staging/storage.sh; then exit 1; fi
if STAGING_ACCOUNT=production bash /test/staging/storage.sh; then exit 1; fi
for code in 200 401 403 429 500; do
  if DENIED_STATUS=$code bash /test/staging/storage.sh 2>/dev/null; then exit 1; fi
done

# Recovery cleanup can run on a fresh runner with only GitHub's run ID.
match=homelab-pbs-123-1-
marked=$match$(openssl rand -hex 16)
other=$match$(openssl rand -hex 16)
mkdir -p "/tmp/files/$marked/rehearsal" "/tmp/files/$other" /tmp/files/unrelated
printf wrong > "/tmp/files/$marked/owner"
touch "/tmp/files/$marked/rehearsal/data"
recover() {
  printf '[gdrive]\ntype = alias\nremote = /tmp/files\n' |
    bash /test/rehearse.sh staging-clean "$match"
}
if recover; then exit 1; fi
rmdir "/tmp/files/$other"
if recover; then exit 1; fi
test -f "/tmp/files/$marked/rehearsal/data"
printf %s "$marked" > "/tmp/files/$marked/owner"
recover
recover
[[ -d /tmp/files/unrelated && ! -d /tmp/files/$marked ]]

export STAGING_REVISION=0123456789012345678901234567890123456789 STAGING_VIP=100.64.0.99
export STAGING_DIR=/tmp/fixture STAGING_DOMAIN=lab.test STAGING_DEADLINE=18000 STAGING_MINUTES=300
export RUNNER_TEMP=/tmp GITHUB_STEP_SUMMARY=/tmp/summary
mkdir "$STAGING_DIR"
echo backup.staging.lab.test > "$STAGING_DIR/host"
date() { if [[ $1 == +%s ]]; then cat /tmp/time; else command date "$@"; fi; }
sleep() { if [[ $1 != 2 ]]; then echo 18000 > /tmp/time; fi; }
free() { :; }
getent() { echo "$STAGING_VIP"; }
git() { echo "$STAGING_REVISION"; }
docker() {
  case $* in
    port*) echo "${BIND:-127.0.0.1}:18500" ;;
    *login.sh*) [[ ${LOGIN:-ok} == ok ]] ;;
    *ready*) [[ ${ALIVE:-ok} == ok ]] ;;
    *) exit 2 ;;
  esac
}
sudo() {
  case $* in
    '-n tailscale status --json') jq -n --arg tag "${TAG:-tag:backup-staging}" --arg vip "${APPROVED-$STAGING_VIP}" \
      '{BackendState:"Running",Self:{Online:true,Tags:[$tag],CapMap:
        (if $vip=="" then {} else {"service-host":[{"svc:backup-staging":[$vip]}]} end)}}' ;;
    '-n tailscale serve --service=svc:backup-staging --tcp=443 tcp://127.0.0.1:18500') echo opened >> /tmp/access ;;
    '-n tailscale serve clear svc:backup-staging') echo closed >> /tmp/access ;;
    *) exit 2 ;;
  esac
}
export -f date sleep free getent git docker sudo
session() { bash /test/staging/session.sh homelab-pbs-recover-0123456789abcdef; }
echo 1000 > /tmp/time
if BIND=0.0.0.0 session; then exit 1; fi
if TAG=tag:ci session; then exit 1; fi
if LOGIN=denied session; then exit 1; fi
if STAGING_DEADLINE=1059 session; then exit 1; fi
test ! -e /tmp/access
if APPROVED= session 2>/dev/null; then exit 1; fi
if APPROVED=100.64.0.100 session 2>/dev/null; then exit 1; fi
test ! -e /tmp/summary
diff -u <(printf 'opened\nclosed\nopened\nclosed\n') /tmp/access
: > /tmp/access
if ALIVE=lost session; then exit 1; fi
session
diff -u <(printf 'opened\nclosed\nopened\nclosed\n') /tmp/access
grep -Fq 'Session ends 1970-01-01 05:00 UTC' /tmp/summary
echo 'Verified staging isolation, time budget, failure and expiry teardown'
