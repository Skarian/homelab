# Sourced by run.sh. Only the gateway sees Drive, never either PVE node.
umask 077
repo=$(cd ../.. && pwd)
work=$(mktemp -d)
export HOMELAB_WORKDIR=$work ANSIBLE_CONFIG=$repo/proxmox/ansible.cfg
export HOMELAB_SSH_CONFIG=$work/ssh_config
export ANSIBLE_SSH_ARGS="-F $HOMELAB_SSH_CONFIG"
ssh-keygen -q -t ed25519 -N '' -f "$work/owner"

source pve.sh
source ../live/backup.sh
source "$repo/proxmox/api-token.sh"
export HOMELAB_NODE=pve1 HOMELAB_INVENTORY=$work/node.ini TEST_HOST=pve1
export PVE_CA_FILE=$work/ca.pem TF_DIR=$work/terraform
export PVE_VM_STORAGE=local-lvm TF_VAR_vm_datastore_id=local-lvm TF_VAR_pve_endpoint TF_VAR_owner_key
TF_VAR_owner_key=$(cat "$work/owner.pub")
printf '[proxmox]\npve1 ansible_host=pve1 ansible_user=root\n' > "$HOMELAB_INVENTORY"
mkdir "$TF_DIR"
cp "$repo"/terraform/{main.tf,provider.tf,versions.tf,.terraform.lock.hcl} ../live/delphi.tf "$TF_DIR/"
connect() {
  proxbase ssh "$1" pve1 -- true
  proxbase env "$1" --format json > "$work/endpoint.json"
  TF_VAR_pve_endpoint=$(jq -er .endpoint "$work/endpoint.json")
  cp "$(jq -er .caCert "$work/endpoint.json")" "$PVE_CA_FILE"
  jq -er '"Host pve1\n  HostName 127.0.0.1\n  Port \(.nodes[0].sshPort)\n  User root\n  IdentityFile \(.sshKey)"' \
    "$work/endpoint.json" > "$HOMELAB_SSH_CONFIG"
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
  node bash -se -- "$TEST_HOST" < network.sh
}

connect trial
bash "$repo/deploy/node.sh"
TRIAL_PASS=resume bash "$repo/deploy/node.sh"
trial_seed incremental
node qm set 302 --onboot 0 --net0 virtio,bridge=vmbr8,link_down=1

echo 'Source fenced and the first backup server and cache are gone'
sed 's/name: trial/name: target/; s/memory: .*/memory: 4G/; s/dataDisks:.*/dataDisks: []/' \
  ../proxmox/cluster.yml > "$work/target.yml"
proxbase create target -f "$work/target.yml" --pve-version 9.2-1
connect target
trial_recover
RESTORED_TRIAL=1 bash "$repo/deploy/node.sh"
echo 'Replacement adopted VM 302 without a Terraform change'

# Also prove that the same point can boot under a new VMID on a different store.
(
  pve_token "$HOMELAB_NODE"
  export SSL_CERT_FILE=$work/ca-bundle.pem
  terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
  test -z "$(terraform -chdir="$TF_DIR" state list)"
)
node 'test ! -e /etc/pve/qemu-server/302.conf'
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
if [[ ${STAGING_DIR:-} ]]; then
  node systemctl disable --now homelab-vm-backup.timer
  bash staging/session.sh "$server"
fi
finish
echo 'Verified cold restore, pinned guest identity, older data, owner SSH and a new backup in the destination namespace'
