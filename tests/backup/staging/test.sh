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

# Exercise the live certificate checks against a private, local test CA.
export SSL_CERT_FILE=/tmp/test-ca.pem STAGING_DOMAIN=lab.test
export GITHUB_EVENT_NAME=workflow_dispatch GITHUB_REF=refs/heads/main
STAGING_PASSWORD=$(openssl rand -hex 18)
export STAGING_PASSWORD STAGING_KEY STAGING_CHAIN
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=TestCA \
  -keyout /tmp/ca.key -out "$SSL_CERT_FILE" 2>/dev/null
issue() {
  openssl req -new -newkey rsa:2048 -nodes -subj /CN=backup.staging.lab.test \
    -addext "subjectAltName=$1" -keyout /tmp/tls.key -out /tmp/tls.csr 2>/dev/null
  openssl x509 -req -days 1 -in /tmp/tls.csr -CA "$SSL_CERT_FILE" -CAkey /tmp/ca.key \
    -copy_extensions copy -out /tmp/tls.pem 2>/dev/null
  STAGING_KEY=$(base64 -w0 /tmp/tls.key)
  STAGING_CHAIN=$(base64 -w0 /tmp/tls.pem)
}
issue DNS:backup.staging.lab.test
STAGING_DIR=/tmp/correct bash /test/staging/prepare.sh
if STAGING_DIR=/tmp/mismatch STAGING_KEY=$(base64 -w0 /tmp/ca.key) bash /test/staging/prepare.sh >/dev/null; then exit 1; fi
issue 'DNS:backup.staging.lab.test,DNS:*.lab.test'
if STAGING_DIR=/tmp/wildcard bash /test/staging/prepare.sh; then exit 1; fi
unset SSL_CERT_FILE STAGING_PASSWORD STAGING_KEY STAGING_CHAIN

export STAGING_DRIVE_CLIENT_ID=fixture.apps.googleusercontent.com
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
    *oauth2.googleapis.com/tokeninfo)
      jq -n --arg client "${ISSUED_TO:-fixture.apps.googleusercontent.com}" --arg grant "${GRANT:-drive.file}" \
        '{aud:$client,scope:("https://www.googleapis.com/auth/"+$grant)}' ;;
    *v3/about*) echo '{"user":{"permissionId":"example-user"}}' ;;
    *v3/files/unreadable-object*) echo "${DENIED_STATUS:-404}" ;;
    *) exit 2 ;;
  esac
}
export -f rclone curl
bash /test/staging/storage.sh
if SCOPE=drive bash /test/staging/storage.sh; then exit 1; fi
if GRANT=drive bash /test/staging/storage.sh 2>/tmp/grant-error; then exit 1; fi
grep -Fq 'Google did not grant exactly drive.file' /tmp/grant-error
if grep -Fq 'test-value' /tmp/grant-error; then exit 1; fi
if ISSUED_TO=another.apps.googleusercontent.com bash /test/staging/storage.sh; then exit 1; fi
if STAGING_DRIVE_CLIENT_ID=another.apps.googleusercontent.com bash /test/staging/storage.sh; then exit 1; fi
if STAGING_ACCOUNT=another-user bash /test/staging/storage.sh; then exit 1; fi
for code in 200 401 403 429 500; do
  if DENIED_STATUS=$code bash /test/staging/storage.sh 2>/tmp/isolation-error; then exit 1; fi
  grep -Fq "HTTP $code, expected 404" /tmp/isolation-error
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
sleep() {
  if [[ ${CANCEL:-} == true ]]; then kill -TERM "$$"; fi
  if [[ $1 != 2 ]]; then echo 18000 > /tmp/time; fi
}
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
    '-n tailscale serve --bg --service=svc:backup-staging --tcp=443 tcp://127.0.0.1:18500') echo opened >> /tmp/access ;;
    '-n tailscale serve clear svc:backup-staging') echo closed >> /tmp/access; [[ ${CLEAR:-ok} == ok ]] ;;
    *) exit 2 ;;
  esac
}
export -f date sleep free getent git docker sudo
session() { bash /test/staging/session.sh homelab-pbs-recover-0123456789abcdef; }
echo 1000 > /tmp/time
if BIND=0.0.0.0 session 2>/tmp/bind-error; then exit 1; fi
grep -Fq 'PBS must listen only on runner loopback' /tmp/bind-error
if TAG=tag:ci session 2>/tmp/tag-error; then exit 1; fi
grep -Fq 'only tag:backup-staging' /tmp/tag-error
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
echo 1000 > /tmp/time
if CLEAR=failed session; then exit 1; fi
: > /tmp/access
echo 1000 > /tmp/time
if CANCEL=true session; then exit 1; fi
diff -u <(printf 'opened\nclosed\n') /tmp/access
echo 'Verified staging isolation, time budget, failure and expiry teardown'
