#!/usr/bin/env bash
# Called inside the PBS test container before writing or deleting in staging.
set -euo pipefail
umask 077
[[ -e /.dockerenv && $RCLONE_CONFIG == /tmp/rclone.conf ]]
[[ ${STAGING_ACCOUNT:?} =~ ^[a-zA-Z0-9_-]{5,100}$ ]]
[[ ${DENIED_FILE:?} =~ ^[a-zA-Z0-9_-]{10,200}$ ]]
# Pin a dedicated staging OAuth app even if the Google account is shared. A folder
# alone cannot limit access. Reject another client, remote or token source.
rclone config dump | jq -e --arg expected "${STAGING_DRIVE_CLIENT_ID:?}" '
  keys == ["gdrive"] and (.gdrive |
    .type == "drive" and .scope == "drive.file" and
    (.client_id == $expected and (.client_id | endswith(".apps.googleusercontent.com"))) and
    (.client_secret | length>0) and
    ((keys - ["type","client_id","client_secret","scope","token","team_drive"]) == []) and
    (.team_drive // "") == "")' >/dev/null
# Let rclone refresh the access token before using the same identity for both checks.
rclone about gdrive: --json >/dev/null
google() {
  rclone config dump |
    jq -er '.gdrive.token | fromjson | .access_token |
      select(type=="string" and length>0 and (test("[[:space:]]")|not)) | "Authorization: Bearer "+.' |
    curl -q -sS -H @- --max-time 30 "$@"
}
# The INI scope cannot narrow a previously issued broad Google grant.
client=$(rclone config dump | jq -er '.gdrive.client_id')
google -f --data '' https://oauth2.googleapis.com/tokeninfo |
  jq -e --arg client "$client" '.aud==$client and (.azp // .aud)==$client and
    .scope=="https://www.googleapis.com/auth/drive.file"' >/dev/null
google -f 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)' |
  jq -e --arg id "$STAGING_ACCOUNT" '.user.permissionId==$id' >/dev/null
# A known, owner-verified, harmless production object must be invisible.
# Reject authentication failures, quota errors and network failures too.
status=$(google "https://www.googleapis.com/drive/v3/files/$DENIED_FILE?fields=id" -o /dev/null -w '%{http_code}')
[[ $status == 404 ]] || { echo 'Staging Drive isolation not established' >&2; exit 1; }
echo 'Verified staging app, Drive account and denied production sentinel'
