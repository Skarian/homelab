#!/usr/bin/env bash
# Shared by enrolled nodes and the two private services.
private_request() (
  # Only activate when stderr is already on a private pipe. A partial
  # successful response could be an enrollment export containing secrets.
  if [[ -z ${HOMELAB_PRIVATE_LOG:-} ]]; then curl -fsS "$@"; exit; fi
  umask 077
  local tmp status=0 info
  tmp=$(mktemp) || exit
  trap 'rm -f -- "$tmp"' EXIT
  info=$(curl -sS --fail-with-body --output "$tmp" --write-out \
    'HTTP %{http_code} method %{method} seconds %{time_total} cf-ray %header{cf-ray} reference %header{x-homelab-error} retry-after %header{retry-after}' "$@") || status=$?
  if (( status )); then
    printf 'curl exit %d %s\n' "$status" "$info" >&2
    if (( status == 22 )); then
      python3 -B "$repo/deploy/diagnostics.py" http < "$tmp" >&2 || echo "Could not decode HTTP error" >&2
    fi
    if [[ -n ${HOMELAB_WORKDIR:-} ]]; then echo 1 > "${HOMELAB_PRIVATE_LOG%/*}/warnings"; fi
    exit "$status"
  fi
  cat "$tmp"
)
cloudflare() {
  private_request -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
    "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/$1" "${@:2}"
}
address_id() {
  cloudflare "dns_records?name.exact=$1" | jq -er --arg name "$1" --arg type "$2" --arg owner "$3" '
    if .success != true or (.result | type) != "array" or (.result_info.total_pages // 1) > 1 then
      error("Incomplete DNS lookup for \($name)")
    else [.result[] | select(.type == "A" or .type == "AAAA" or .type == "CNAME")] |
      if length == 0 then ""
      elif length == 1 and .[0].name == $name and .[0].type == $type and .[0].comment == $owner and .[0].id
        then .[0].id
      else error("Unrelated or conflicting DNS record for \($name)") end
    end'
}
publish_address() {
  local fqdn=$1 address=$2 record id
  record=$(jq -nc --arg n "$fqdn" --arg a "$address" '{type:"A", name:$n, content:$a, proxied:false, ttl:60, comment:$n}')
  id=$(address_id "$fqdn" A "$fqdn")
  cloudflare "dns_records${id:+/$id}" -X "$([[ -n $id ]] && echo PUT || echo POST)" --data "$record" |
    jq -er '.result.id' > /dev/null
  progress "Checking DNS for $fqdn"
  bash "$repo/deploy/wait-dns.sh" "$fqdn" "$address" "$(jq .ttl <<<"$record")"
}
