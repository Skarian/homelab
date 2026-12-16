#!/usr/bin/env bash
# Allow the cached address or missing name to expire before counting the new TTL.
set -euo pipefail
name=$1 expected=${2:-} ttl=${3:-60}
ready() {
  resolved=$(getent ahostsv4 "$name" | awk '{print $1}' | sort -u) &&
    [[ -n $resolved && ( -z $expected || $resolved == "$expected" ) ]]
}
if ready; then exit 0; fi
answer=$(dig +noall +comments +answer +authority "$name" A || true)
echo "$answer"
cached=$(awk '$4 ~ /^(A|SOA)$/ && $2 ~ /^[0-9]+$/ {print $2; exit}' <<<"$answer")
deadline=$((SECONDS + ttl + ${cached:-0}))
echo "Waiting for $name (record TTL ${ttl}s, remaining cache ${cached:-0}s)"
until ready; do
  if (( SECONDS >= deadline )); then
    echo "$name resolved to ${resolved:-no address}, expected ${expected:-an IPv4 address}" >&2
    dig +noall +comments +answer +authority "$name" A || true
    curl -fsS -H 'accept: application/dns-json' --get --data-urlencode "name=$name" https://cloudflare-dns.com/dns-query |
      jq '{Status, Answer, Authority}' || true
    exit 1
  fi
  sleep 2
done
