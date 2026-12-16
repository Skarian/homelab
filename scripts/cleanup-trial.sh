#!/usr/bin/env bash
# Also runnable on a fresh runner after cancellation. Never derive targets from lab inventory.
set -eu
[[ $1 =~ ^[0-9]+-[0-9]+$ ]] || exit 2
worker=enroll-test-$1
api() {
  curl -sS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/$1" "${@:2}"
}
remove() {
  local code response
  response=$(mktemp)
  code=$(api "$1" -X DELETE -o "$response" -w '%{http_code}') || code=000
  echo "DELETE $2 returned HTTP $code"
  if [[ $code != 2?? && $code != 404 ]]; then
    jq -r '.errors[]? | "Cloudflare error \(.code): \(.message)"' "$response" || true
    return 1
  fi
  rm -f "$response"
}
zone=zones/$CLOUDFLARE_ZONE_ID/dns_records
status=0
for name in probe-$1.$DOMAIN target-$1.$DOMAIN app.probe-$1.$DOMAIN; do
  echo "Checking trial DNS for $name"
  if records=$(api "$zone?type=A&name=$name" -f); then
    if ids=$(jq -r --arg name "$name" '.result[] | select(.name == $name and .comment == $name) | .id' <<<"$records"); then
      for id in $ids; do remove "$zone/$id" "$name" || status=1; done
    else status=1; fi
  else status=1; fi
done
remove "accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$worker" "$worker" || status=1
exit "$status"
