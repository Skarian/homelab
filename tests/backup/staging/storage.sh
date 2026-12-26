#!/usr/bin/env bash
# Called inside the PBS test container before writing or deleting in staging.
set -euo pipefail
umask 077
[[ -e /.dockerenv && $RCLONE_CONFIG == /tmp/rclone.conf ]]
[[ ${STAGING_ACCOUNT:?} =~ ^[a-zA-Z0-9_-]{5,100}$ ]]
[[ ${DENIED_FILE:?} =~ ^[a-zA-Z0-9_-]{10,200}$ ]]
# One dedicated OAuth client and Google account. A path or folder setting
# is not a credential boundary. Reject another remote or token source.
rclone config dump | jq -e '
  keys == ["gdrive"] and (.gdrive |
    .type == "drive" and .scope == "drive.file" and
    (.client_id | endswith(".apps.googleusercontent.com")) and
    (.client_secret | length>0) and
    ((keys - ["type","client_id","client_secret","scope","token","team_drive"]) == []) and
    (.team_drive // "") == "")' >/dev/null
# Let rclone refresh the access token before using the same identity for both checks.
rclone about gdrive: --json >/dev/null
drive() {
  rclone config dump |
    jq -er '.gdrive.token | fromjson | .access_token |
      select(type=="string" and length>0 and (test("[[:space:]]")|not)) | "Authorization: Bearer "+.' |
    curl -q -sS -H @- --max-time 30 "https://www.googleapis.com/drive/v3/$1" "${@:2}"
}
drive 'about?fields=user(permissionId)' -f | jq -e --arg id "$STAGING_ACCOUNT" '.user.permissionId==$id' >/dev/null
# A known, owner-verified, harmless production object must be invisible.
# Reject authentication failures, quota errors and network failures too.
status=$(drive "files/$DENIED_FILE?fields=id" -o /dev/null -w '%{http_code}')
[[ $status == 404 ]] || { echo 'Staging Drive isolation not established' >&2; exit 1; }
echo 'Verified dedicated staging account and denied production sentinel'
