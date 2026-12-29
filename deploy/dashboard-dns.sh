#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
source "$repo/deploy/dns.sh"
progress() { echo "$*"; }
name=$1 address=$2
[[ $name =~ ^(home|backup)\.([a-z0-9-]+\.)+[a-z]{2,}$ ]]
[[ $address =~ ^100\.([0-9]{2,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]]
(( 10#${BASH_REMATCH[1]} >= 64 && 10#${BASH_REMATCH[1]} <= 127 &&
   10#${BASH_REMATCH[2]} <= 255 && 10#${BASH_REMATCH[3]} <= 255 ))
check() {
  private_request --connect-timeout 15 --max-time 45 --retry 2 --noproxy '*' "$@" \
    "https://$name/api2/json/access/domains" | jq -e 'any(.data[]; .realm=="pam")' >/dev/null
}
# Keep the existing record in place until the candidate serves a trusted login.
check --resolve "$name:443:$address"
publish_address "$name" "$address"
check
