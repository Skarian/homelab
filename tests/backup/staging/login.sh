#!/usr/bin/env bash
# Inside the disposable PBS container. Only the read-only account can log in.
set -euo pipefail
umask 077
[[ -e /.dockerenv && $PWD == /fixture ]]
stage=/run/staging
host=$(<"$stage/host")
[[ $host =~ ^backup\.staging\.[a-z0-9.-]+$ ]]

case $1 in
  certificate)
    # Run before the proxy first reads its native certificate, so both PVE
    # and the browser see the same certificate for this entire restore.
    install -o root -g backup -m 0640 "$stage/key.pem" /etc/proxmox-backup/proxy.key
    install -o root -g backup -m 0644 "$stage/chain.pem" /etc/proxmox-backup/proxy.pem
    ;;
  account)
    [[ $(wc -c < "$stage/password") -ge 32 && $(wc -l < "$stage/password") == 0 ]]
    useradd --no-create-home --shell /usr/sbin/nologin tester
    printf 'tester:%s\n' "$(<"$stage/password")" | chpasswd
    proxmox-backup-manager user create tester@pam
    proxmox-backup-manager acl update / Audit --auth-id tester@pam
    ;;
  verify)
    directory=$(mktemp -d)
    trap 'rm -rf "$directory"' EXIT
    options=(--noproxy '*' --max-time 30 --resolve "$host:8007:127.0.0.1")
    if [[ $host == backup.staging.lab.invalid ]]; then options+=(--cacert "$stage/chain.pem"); fi
    request() { curl -qfsS "${options[@]}" "$@"; }
    request "https://$host:8007/" > "$directory/page"
    grep -iq '<title>.*Proxmox' "$directory/page"
    grep -iq '<script' "$directory/page"
    base=https://$host:8007/api2/json
    request "$base/access/ticket" --data-urlencode username=tester@pam --data-urlencode "password@$stage/password" |
      jq -er '.data | select(.username=="tester@pam" and (.ticket | length>0)) |
        "Cookie: PBSAuthCookie="+(.ticket|@uri)' > "$directory/auth"
    request "$base/access/permissions" --header "@$directory/auth" > "$directory/permissions"
    jq -e '(.data | [.[] | keys[]] | unique) as $privileges |
      ($privileges | index("Datastore.Audit") != null and all(.[]; endswith(".Audit")))' \
      "$directory/permissions" >/dev/null
    for ns in first second; do
      request "$base/admin/datastore/rehearsal/snapshots?ns=$ns" --header "@$directory/auth" |
        jq -e --arg ns "$ns" '.data | if $ns=="first" then
          [.[] | select(."backup-type"=="vm" and ."backup-id"=="302")] | length == 2
        else any(.[]; ."backup-type"=="vm" and ."backup-id"=="402") end' >/dev/null
    done
    echo "Staging login verified both backup generations and the restored VM with audit access"
    ;;
  *) exit 2 ;;
esac
