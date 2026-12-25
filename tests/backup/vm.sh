# Sourced by run.sh. Only the gateway sees Drive, never either PVE node.
umask 077
repo=$(cd ../.. && pwd)
work=$(mktemp -d)
export HOMELAB_WORKDIR=$work ANSIBLE_CONFIG=$repo/proxmox/ansible.cfg
export HOMELAB_SSH_CONFIG=$work/ssh_config
export ANSIBLE_SSH_ARGS="-F $HOMELAB_SSH_CONFIG"
ssh-keygen -q -t ed25519 -N '' -f "$work/owner"

node() { ssh -F "$HOMELAB_SSH_CONFIG" pve1 "$@"; }
guest() { ssh -F "$HOMELAB_SSH_CONFIG" delphi "$@"; }
connect() {
  proxbase ssh "$1" pve1 -- true
  proxbase env "$1" --format json | jq -er '
    "Host pve1\n  HostName 127.0.0.1\n  Port \(.nodes[0].sshPort)\n  User root\n  IdentityFile \(.sshKey)"' > "$HOMELAB_SSH_CONFIG"
  cat >> "$HOMELAB_SSH_CONFIG" <<EOF
  UserKnownHostsFile ${XDG_DATA_HOME:-$HOME/.local/share}/proxbase/clusters/$1/run/known_hosts
Host delphi
  HostName 192.0.2.11
  HostKeyAlias delphi
  User debian
  IdentityFile $work/owner
  UserKnownHostsFile $work/known_hosts
  ProxyJump pve1
Host *
  IdentitiesOnly yes
  BatchMode yes
  StrictHostKeyChecking yes
  ConnectTimeout 15
  ServerAliveInterval 30
EOF
  node bash -se <<'PVE'
    ip link add vmbr8 type bridge
    ip addr add 192.0.2.1/24 dev vmbr8
    ip link set vmbr8 up
    test -z "$(ls -A /sys/class/net/vmbr8/brif)"
PVE
}

gateway() {
  local port
  server=homelab-pbs-$1-$(openssl rand -hex 8)
  options=(--name "$server" --publish 127.0.0.1::8007)
  phase "$1" vm &
  pid=$!
  until docker exec "$server" test -f /tmp/ready 2>/dev/null; do kill -0 "$pid"; sleep 2; done
  port=$(docker port "$server" 8007/tcp)
  [[ $port =~ ^127\.0\.0\.1:([0-9]+)$ ]]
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
  ansible-playbook -i "$work/inventory" "$repo/backups/vm/configure.yml"
  node bash -se < timer.sh
}
points() {
  node pvesh get "/nodes/pve1/storage/trial-$1/content" --vmid "$2" --output-format json |
    jq -er --argjson id "$2" '.[] | select(.vmid==$id and .format=="pbs-vm" and .encrypted) | .volid' | sort
}
boot() {
  node bash -se -- "$1" <<'PVE'
    set -u
    qm start "$1"
    until qm guest cmd "$1" ping >/dev/null 2>&1; do
      test "$(qm status "$1")" = "status: running"
      sleep 2
    done
PVE
  node qm guest exec "$1" --timeout 0 -- cloud-init status --wait |
    jq -e '.exitcode==0 and (.["out-data"] | contains("done"))'
  node qm guest exec "$1" -- cat /etc/ssh/ssh_host_ed25519_key.pub |
    jq -er 'select(.exitcode==0) | "delphi " + (.["out-data"] | rtrimstr("\n"))' > "$work/observed"
  if [[ $1 == 302 ]]; then cp "$work/observed" "$work/known_hosts"; fi
  cmp "$work/observed" "$work/known_hosts"
  guest 'test -z "$(ip route show default)" && test "$(id -un)" = debian && test -b /dev/sda'
}

connect trial
node 'cat > /run/trial-storage && bash /run/trial-storage' < "$repo/proxmox/storage.sh"
pin=$repo/images/debian/template.yml
node bash -se -- local 9001 debian "$(awk '/^url:/ {print $2}' "$pin")" "$(awk '/^sha256:/ {print $2}' "$pin")" \
  < "$repo/images/prepare-template.sh"
node 'cat > /run/owner.pub' < "$work/owner.pub"
node bash -se <<'PVE'
  qm clone 9001 302 --full --name delphi --storage homelab
  qm resize 302 scsi0 14G
  qm set 302 --onboot 0 --memory 1024 --net0 virtio,bridge=vmbr8 \
    --ipconfig0 ip=192.0.2.11/24 --ciuser debian --sshkeys /run/owner.pub
PVE
boot 302
guest 'echo saved > marker && dd if=/dev/urandom of=payload bs=1M count=32 status=none && sync &&
       sha256sum marker payload .ssh/authorized_keys /etc/machine-id /etc/ssh/ssh_host_ed25519_key.pub' > "$work/saved"
gateway seed
attach first
scheduled first
points first 302 > "$work/selected"
[[ $(wc -l < "$work/selected") == 1 ]]
guest 'echo newer > marker && dd if=/dev/urandom of=payload bs=1M count=32 status=none && sync'
node systemctl start homelab-vm-backup.service
node journalctl -u homelab-vm-backup.service -o cat | grep -F 'using fast incremental mode'
points first 302 > "$work/latest"
[[ $(wc -l < "$work/latest") == 2 ]]
guest 'echo unsaved > marker && sync'
node bash -se <<'PVE'
  systemctl disable --now homelab-vm-backup.timer
  qm shutdown 302 --timeout 120
  qm set 302 --onboot 0 --net0 virtio,bridge=vmbr8,link_down=1
  pvesm set trial-first --disable 1
  test "$(qm status 302)" = 'status: stopped'
PVE
finish

echo 'Source fenced and the first backup server and cache are gone'
sed 's/name: trial/name: target/; s/memory: .*/memory: 4G/; s/dataDisks:.*/dataDisks: []/' \
  ../proxmox/cluster.yml > "$work/target.yml"
proxbase create target -f "$work/target.yml" --pve-version 9.2-1
connect target
gateway recover
attach first
points first 302 | cmp - "$work/latest"
selected=$(cat "$work/selected")
[[ $selected =~ ^trial-first:backup/vm/302/[0-9TZ:-]+$ ]]
node pvesm set local --content images,iso,vztmpl,backup,snippets
node qmrestore "$selected" 402 --storage local
node bash -se <<'PVE'
  test "$(qm status 402)" = 'status: stopped'
  qm set 402 --onboot 0
  qm config 402 | grep -E '^net0: .*bridge=vmbr8(,|$)'
  pvesm remove trial-first
PVE
boot 402
guest 'sha256sum -c - && grep -Fx saved marker' < "$work/saved"
attach second
scheduled second
points second 402 > "$work/moved"
[[ $(wc -l < "$work/moved") == 1 ]]
finish
echo 'Verified cold restore, pinned guest identity, older data, owner SSH and a new backup in the destination namespace'
