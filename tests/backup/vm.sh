# Sourced by run.sh. Only the gateway sees Drive, never either PVE node.
umask 077
repo=$(cd ../.. && pwd)
work=$(mktemp -d)
export HOMELAB_WORKDIR=$work ANSIBLE_CONFIG=$repo/proxmox/ansible.cfg
export HOMELAB_SSH_CONFIG=$work/ssh_config
export ANSIBLE_SSH_ARGS="-F $HOMELAB_SSH_CONFIG"
ssh-keygen -q -t ed25519 -N '' -f "$work/owner"

source pve.sh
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
