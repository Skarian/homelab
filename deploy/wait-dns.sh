#!/usr/bin/env bash
set -euo pipefail
name=$1 expected=${2:-} ttl=${3:-60}
ready() {
  resolved=$(getent ahostsv4 "$name" | awk '{print $1}' | sort -u) &&
    [[ -n $resolved && ( -z $expected || $resolved == "$expected" ) ]]
}
if ready; then exit 0; fi
answer=$(dig +noall +comments +answer +authority "$name" A) || echo "Initial DNS query for $name exited $?" >&2
echo "$answer" >&2
cached=$(awk '$4 ~ /^(A|SOA)$/ && $2 ~ /^[0-9]+$/ {print $2; exit}' <<<"$answer")
deadline=$((SECONDS + ttl + ${cached:-0}))
echo "Waiting for $name (record TTL ${ttl}s, remaining cache ${cached:-0}s)"
until ready; do
  if (( SECONDS >= deadline )); then
    echo "$name resolved to ${resolved:-no address}, expected ${expected:-an IPv4 address}" >&2
    dig +noall +comments +answer +authority "$name" A >&2 || echo "Final DNS query for $name exited $?" >&2
    curl -fsS -H 'accept: application/dns-json' --get --data-urlencode "name=$name" https://cloudflare-dns.com/dns-query |
      jq '{Status, Answer, Authority}' >&2 || echo "Cloudflare DNS check for $name failed (curl and jq exits ${PIPESTATUS[*]})" >&2
    exit 1
  fi
  sleep 2
done
