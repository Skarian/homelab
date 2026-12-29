# Shared by the two-host backup fixture and the real installer rehearsal.
# pve1 is a local SSH alias with a separately pinned host key.
node() { ssh -F "$HOMELAB_SSH_CONFIG" pve1 "$@"; }
guest() { ssh -F "$HOMELAB_SSH_CONFIG" delphi "$@"; }
gateway() {
  local port reason status=0
  server=homelab-pbs-$1-$(openssl rand -hex 8)
  options=(--name "$server" --publish 127.0.0.1::8007)
  phase "$1" vm &
  pid=$!
  until reason=$(docker exec "$server" test -f /tmp/ready 2>&1); do
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" || status=$?
      echo "PBS $1 exited before readiness (exit $status) $reason" >&2
      server=
      return "$((status ? status : 1))"
    fi
    sleep 2
  done
  port=$(docker port "$server" 8007/tcp)
  [[ $port =~ ^127\.0\.0\.1:([0-9]+)$ ]] || { echo 'PBS must listen only on runner loopback' >&2; return 1; }
  tunnel=$work/tunnel
  ssh -F "$HOMELAB_SSH_CONFIG" -fNM -S "$tunnel" -o ExitOnForwardFailure=yes \
    -R "127.0.0.1:8007:$port" pve1
}
finish() {
  ssh -F "$HOMELAB_SSH_CONFIG" -S "$tunnel" -O exit pve1
  tunnel=
  docker exec "$server" touch /tmp/finish
  wait "$pid"
  server=
}
attach() {
  docker exec "$server" tar cf - -C /tmp fingerprint "$1" -C /fixture key |
    node 'umask 077; mkdir -p /run/trial && tar xf - -C /run/trial'
  node bash -se -- "$1" <<'PVE'
    set -u
    cd /run/trial
    pvesm add pbs "trial-$1" --server 127.0.0.1 --datastore rehearsal --namespace "$1" \
      --fingerprint "$(cat fingerprint)" --username "root@pam!$1" --disable 1 --encryption-key /run/trial/key
    cat "$1" > "/etc/pve/priv/storage/trial-$1.pw"
    rm "$1" key
    pvesm set "trial-$1" --disable 0
    pvesm status --storage "trial-$1"
PVE
}
scheduled() {
  printf '[proxmox]\n%s ansible_host=pve1 ansible_user=root\n' "$1" > "$work/inventory"
  docker exec "$server" proxmox-backup-client key show /fixture/key --output-format json |
    jq -e --arg ns "$1" '{storage: ("trial-" + $ns), namespace: $ns, recovery_fingerprint: .fingerprint}' \
      > "$work/vm-backup-$1.json"
  if [[ -s $work/report.json ]]; then
    jq --slurpfile report "$work/report.json" '.report=$report[0]' "$work/vm-backup-$1.json" > "$work/with-report"
    mv "$work/with-report" "$work/vm-backup-$1.json"
  fi
  ansible-playbook -i "$work/inventory" "$repo/backups/vm/configure.yml"
  node bash -se < timer.sh
}
points() {
  node pvesh get "/nodes/${TEST_HOST:-pve1}/storage/trial-$1/content" --vmid "$2" --output-format json |
    jq -er --argjson id "$2" '.[] | select(.vmid==$id and .format=="pbs-vm" and .encrypted) | .volid' | sort
}
verify_guest() {
  node qm guest exec "$1" --timeout 0 -- cloud-init status --wait |
    jq -e '.exitcode==0 and (.["out-data"] | contains("done"))'
  node qm guest exec "$1" -- cat /etc/ssh/ssh_host_ed25519_key.pub |
    jq -er 'select(.exitcode==0) | "delphi " + (.["out-data"] | rtrimstr("\n"))' > "$work/observed"
  if [[ ! -e $work/known_hosts ]]; then cp "$work/observed" "$work/known_hosts"; fi
  cmp "$work/observed" "$work/known_hosts"
  guest 'test -z "$(ip route show default)" && test "$(id -un)" = debian && test -b /dev/sda'
}

boot() {
  node bash -se -- "$1" <<'PVE'
    set -u
    qm start "$1"
    last=
    until reason=$(qm guest cmd "$1" ping 2>&1 >/dev/null); do
      if [[ $reason != "$last" ]]; then echo "VM $1 guest agent pending. $reason" >&2; last=$reason; fi
      status=$(qm status "$1")
      [[ $status == "status: running" ]] || { echo "VM $1 stopped before guest agent readiness. $status" >&2; exit 1; }
      sleep 2
    done
PVE
  verify_guest "$1"
}
