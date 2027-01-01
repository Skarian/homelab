#!/usr/bin/env bash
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
# The test must not configure packages on this machine.
dpkg() { test "$*" = '--configure -a'; }
export -f dpkg
echo fake > "$tmp/authkey"
curl() {
  case "$*" in
    *install.sh*) echo 'echo "401 Unauthorized" >&2; exit 100' > install.sh ;;
    */enroll/*) cat >> "$tmp/events" ;;
    *dns_records\?*) echo '{"result":[{"id":"owned","name":"lab-123-1.example.org","comment":"lab-123-1.example.org"},{"id":"unrelated","name":"lab-123-2.example.org","comment":"lab-123-2.example.org"},{"id":"other","name":"lab-123-1.example.org"}]}' ;;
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

# systemd ends a stalled attempt with SIGTERM. It has to leave a report.
: > "$tmp/events"
mkdir "$tmp/slow"
printf '#!/bin/sh\nexec sleep 30\n' > "$tmp/slow/sh"
chmod +x "$tmp/slow/sh"
status=0
(cd "$tmp" && PATH="$tmp/slow:$PATH" setsid timeout 3 bash ./service) || status=$?
test "$status" = 124
jq -se 'last | .phase == "install" and .code == 143 and (.detail | contains("time limit"))' "$tmp/events"
grep -Fxq 'TimeoutStartSec=30min' enroll/src/first-boot.sh
bash tests/live/cleanup.sh 123-1
grep -q 'dns_records/owned ' "$tmp/deleted"
grep -q 'scripts/enroll-test-123-1 ' "$tmp/deleted"
test "$(wc -l < "$tmp/deleted")" = 2

sed -i 's/missing-test-client/tailscale/g;s|/etc/pve/pve-root-ca.pem|ca.pem|g;s|/etc/ssh/|./|g;s/__DHCP__/false/' "$tmp/service"
echo fake > "$tmp/ca.pem"
echo host > "$tmp/ssh_host_test_key.pub"
lsblk() {
  if [[ $1 == -snro ]]; then echo "part LVM2_member 7a54ec8d-076e-434e-902e-f87e37c60a90"
  else echo '{"blockdevices":[]}'; fi
}
systemctl() { test "$*" = 'disable homelab-enroll.service'; }
curl() {
  case "$*" in
    */enroll/keys) [[ $backend != Running ]] || return 1; jq -e '.host_keys == "host\n" and .os_partition == "7a54ec8d-076e-434e-902e-f87e37c60a90"' >/dev/null; echo renewed ;;
    */enroll/joined) jq -e '.node_id == "joined"' > confirmed ;;
    */enroll/progress) cat >/dev/null ;;
    *) return 1 ;;
  esac
}
tailscale() {
  case "$1" in
    status) printf '{"BackendState":"%s","Self":{"ID":"joined"}}' "$backend" ;;
    up) test "$backend" != Running && grep -Fxq renewed authkey && touch connected ;;
    *) return 1 ;;
  esac
}
# The stubs are shell functions, which the real timeout cannot run.
timeout() { [[ $1 != -k ]] || shift 2; shift; "$@"; }
export -f lsblk systemctl curl tailscale timeout
backend=Running bash "$tmp/service"
test -s "$tmp/confirmed"
test ! -e "$tmp/authkey"
test ! -e "$tmp/connected"
echo expired > "$tmp/authkey"
: > "$tmp/confirmed"
backend=NeedsLogin bash "$tmp/service"
test -e "$tmp/connected"
test -s "$tmp/confirmed"
test ! -e "$tmp/authkey"
backend=NoState bash "$tmp/service"
test ! -e "$tmp/authkey"
