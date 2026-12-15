#!/usr/bin/env bash
# Exercise the generated service and interrupted cleanup without provider access.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export tmp DOMAIN=example.org CLOUDFLARE_API_TOKEN=fake CLOUDFLARE_ZONE_ID=zone CLOUDFLARE_ACCOUNT_ID=account
sed -n "/^cat > .*homelab-enroll <<'EOF'/,/^EOF$/p" enroll/src/first-boot.sh |
  sed '1d;$d;s|^cd /var/lib/homelab-enroll|cd "$tmp"|;s|/etc/apt/sources.list.d/|./|;s/command -v tailscale/command -v missing-test-client/' > "$tmp/service"
printf 'URIs: https://enterprise.proxmox.com/debian/pve\nComponents: pve-enterprise\n' > "$tmp/pve-enterprise.sources"
printf 'URIs: https://enterprise.proxmox.com/debian/ceph-squid\nComponents: enterprise\n' > "$tmp/ceph.sources"
touch "$tmp/nonce"
echo fake > "$tmp/authkey"
curl() {
  case "$*" in
    *install.sh*) echo 'echo "401 Unauthorized" >&2; exit 100' > install.sh ;;
    */enroll/*) cat >> "$tmp/events" ;;
    *dns_records\?*) echo '{"result":[{"id":"owned","name":"probe-123-1.example.org","comment":"probe-123-1.example.org"},{"id":"app","name":"app.probe-123-1.example.org","comment":"app.probe-123-1.example.org"},{"id":"other","name":"probe-123-1.example.org"}]}' ;;
    *DELETE*) echo "$*" >> "$tmp/deleted"; printf 204 ;;
    *) return 1 ;;
  esac
}
export -f curl
status=0
bash "$tmp/service" || status=$?
test "$status" = 100
grep -Fxq 'Components: pve-no-subscription' "$tmp/pve-enterprise.sources"
grep -Fxq 'Components: no-subscription' "$tmp/ceph.sources"
grep -Fxq 'URIs: http://download.proxmox.com/debian/pve' "$tmp/pve-enterprise.sources"
grep -Fxq 'URIs: http://download.proxmox.com/debian/ceph-squid' "$tmp/ceph.sources"
jq -se 'map(.phase) == ["download","install","install"] and last.code == 100 and
  (last.detail | contains("401 Unauthorized"))' "$tmp/events"
bash scripts/cleanup-trial.sh 123-1
grep -q 'dns_records/owned ' "$tmp/deleted"
grep -q 'scripts/enroll-test-123-1 ' "$tmp/deleted"
grep -q 'dns_records/app ' "$tmp/deleted"
test "$(wc -l < "$tmp/deleted")" = 3
