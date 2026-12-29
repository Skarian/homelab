#!/usr/bin/env bash
# Called inside the PBS test container before writing or deleting in staging.
set -euo pipefail
umask 077
[[ -e /.dockerenv && $RCLONE_CONFIG == /tmp/rclone.conf ]] ||
  { echo 'Run the Drive check in the PBS test container with its temporary config' >&2; exit 1; }
[[ ${STAGING_ACCOUNT:?} =~ ^[a-zA-Z0-9_-]{5,100}$ ]] || { echo 'Invalid STAGING_ACCOUNT ID' >&2; exit 1; }
[[ ${DENIED_FILE:?} =~ ^[a-zA-Z0-9_-]{10,200}$ ]] || { echo 'Invalid DENIED_FILE ID' >&2; exit 1; }
# Pin a dedicated staging OAuth app even if the Google account is shared. A folder
# alone cannot limit access. Reject another client, remote or token source.
rclone config dump | jq -e --arg expected "${STAGING_DRIVE_CLIENT_ID:?}" '
  if keys != ["gdrive"] or .gdrive.type != "drive" then error("Expected only the staging gdrive remote")
  elif .gdrive.scope != "drive.file" then error("The staging remote needs drive.file scope")
  elif .gdrive.client_id != $expected or (.gdrive.client_id | endswith(".apps.googleusercontent.com") | not)
    then error("The staging remote differs from STAGING_DRIVE_CLIENT_ID")
  elif (.gdrive.client_secret | length) == 0 then error("Missing staging Drive client secret")
  elif (.gdrive | keys - ["type","client_id","client_secret","scope","token","team_drive"]) != []
    then error("Unexpected settings in staging Drive config")
  elif (.gdrive.team_drive // "") != "" then error("Staging requires My Drive")
  else true end' >/dev/null
# Let rclone refresh the access token before using the same identity for both checks.
rclone about gdrive: --json >/dev/null
google() {
  rclone config dump |
    jq -er '(.gdrive.token | try fromjson catch error("Invalid staging Drive token JSON")) | .access_token |
      if type=="string" and length>0 and (test("[[:space:]]")|not) then "Authorization: Bearer "+.
      else error("Missing or malformed staging Drive access token") end' |
    curl -q -sS -H @- --max-time 30 "$@"
}
# The INI scope cannot narrow a previously issued broad Google grant.
client=$(rclone config dump | jq -er '.gdrive.client_id')
google -f --data '' https://oauth2.googleapis.com/tokeninfo |
  jq -e --arg client "$client" 'if .aud!=$client or (.azp // .aud)!=$client then error("Google issued the staging grant to another client")
    elif .scope!="https://www.googleapis.com/auth/drive.file" then error("Google did not grant exactly drive.file for staging")
    else true end' >/dev/null || { echo 'Could not verify the staging Google grant' >&2; exit 1; }
google -f 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId)' |
  jq -e --arg id "$STAGING_ACCOUNT" '.user.permissionId==$id' >/dev/null ||
  { echo 'Could not confirm the signed-in Drive account matches STAGING_ACCOUNT' >&2; exit 1; }
# A known, owner-verified, harmless production object must be invisible.
# Reject authentication failures, quota errors and network failures too.
status=$(google "https://www.googleapis.com/drive/v3/files/$DENIED_FILE?fields=id" -o /dev/null -w '%{http_code}')
[[ $status == 404 ]] || { echo "Staging Drive isolation check returned HTTP $status, expected 404" >&2; exit 1; }
echo 'Verified staging app, Drive account and denied production sentinel'
