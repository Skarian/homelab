#!/usr/bin/env bash
# Shared by enrolled nodes and the two private services.
cloudflare() {
  curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'Content-Type: application/json' \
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
