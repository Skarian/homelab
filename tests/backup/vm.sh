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
export PVE_VM_STORAGE=local-lvm TF_VAR_vm_datastore_id=homelab TF_VAR_pve_endpoint TF_VAR_owner_key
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

layout() {
  node pvs --noheadings --units b --nosuffix -o vg_name,pv_size |
    awk -v count="$1" '$1=="homelab" { n++; if (($2 < 20*1024^3) != (count == 3)) exit 1 }
      END { if (n != count) exit 1 }'
  node qm config 302 | grep '^scsi0: homelab:'
  guest 'test "$(lsblk -dn -o TYPE | grep -cx disk)" = 1 &&
    test "$(sudo blockdev --getsize64 /dev/sda)" = "$((20*1024*1024*1024))" &&
    test "$(df --output=size -B1 / | tail -1)" -gt "$((12*1024*1024*1024))" &&
    test "$(findmnt -n -o TARGET -T "$HOME")" = /'
  echo "One 20 GiB workload disk on $1 physical volume(s)"
}

return_source() (
  export HOMELAB_SSH_CONFIG=$work/source
  proxbase start trial
  ready_by=$((SECONDS+360))
  until restarted=$(node cat /proc/sys/kernel/random/boot_id); do
    (( SECONDS < ready_by )) || { echo 'Original host did not return' >&2; exit 1; }
    sleep 3
  done
  [[ $restarted != "$boot_id" ]]
  node 'systemctl is-system-running --wait; systemctl is-active pve-guests.service'
  [[ $(node qm status 302) == 'status: stopped' ]]
  node qm config 302 | grep -E '^net0: .*link_down=1'
  node pvesh get /nodes/pve1/qemu/302/config --output-format json | jq -e '(.onboot // 0) == 0'
  [[ $(node systemctl is-enabled homelab-vm-backup.timer) == disabled ]]
  for storage in homelab trial-first; do
    node pvesh get "/storage/$storage" --output-format json | jq -e '.disable == 1'
  done
  echo 'Returning source kept the original VM, pool and backup writer offline'
)

connect trial
bash "$repo/deploy/node.sh"
TRIAL_PASS=resume bash "$repo/deploy/node.sh"
verify_guest 302
layout 3
trial_seed incremental
node qm set 302 --onboot 0 --net0 virtio,bridge=vmbr8,link_down=1
node pvesm set homelab --disable 1
node vgchange -an homelab
boot_id=$(node cat /proc/sys/kernel/random/boot_id)
cp "$HOMELAB_SSH_CONFIG" "$work/source"

sed 's/name: trial/name: target/; s/memory: .*/memory: 4G/; s/dataDisks:.*/dataDisks: [{size: 36G}]/' \
  ../proxmox/cluster.yml > "$work/target.yml"
proxbase create target -f "$work/target.yml" --pve-version 9.2-1
proxbase stop trial
echo 'Source host and three-drive pool offline. The first backup server and cache are gone.'
connect target
node 'cat > /run/trial-storage && bash /run/trial-storage' < "$repo/proxmox/storage.sh"
trial_recover homelab
layout 1
RESTORED_TRIAL=1 bash "$repo/deploy/node.sh"
echo 'Replacement adopted VM 302 without a Terraform change'
return_source
guest 'grep -Fx saved marker'
proxbase stop trial

# Also prove that the same point can boot under a new VMID on a different store.
saved_net=$(node qm config 302 | sed -n 's/^net0: //p')
[[ $saved_net =~ ^virtio=[0-9A-Fa-f:]+,bridge=vmbr8(,|$) ]]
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
node pvesm remove trial-first
# Use the identical bundle, credential handoff, temporary registration and
# isolated restore as the trusted action. No production vault or Worker.
PYTHONPATH="$repo/deploy" python3 -B - "$work" "$server" <<'PY'
import base64, os, secrets, subprocess, sys
from pathlib import Path
from restore import deliver
work = Path(sys.argv[1])
def fixture(name):
    return subprocess.check_output(["docker", "exec", sys.argv[2], "cat", "/tmp/" + name], text=True).strip()
job = {"id": secrets.token_hex(16), "source": "first", "destination": "pve1", "target": 402,
       "storage": "local", "snapshot": (work / "selected").read_text().strip().split(":backup/")[1]}
access = {"server": "127.0.0.1", "fingerprint": fixture("fingerprint"), "token": fixture("first"),
          "key": base64.b64encode((work / "recovery-key").read_bytes()).decode()}
deliver(["ssh", "-T", "-F", os.environ["HOMELAB_SSH_CONFIG"], "pve1"], job, access)
PY
# The stock PVE image has pvesh. Parse its JSON on the runner with jq.
node qm status 402 | grep -Fx 'status: stopped'
node pvesh get /nodes/pve1/qemu/402/config --output-format json |
  jq -e '.name == "restore-402" and (.onboot // 0) == 0 and .tags == "homelab-restore" and
    all(keys[]; test("^(net|hostpci|usb|virtiofs|parallel)[0-9]+$") | not)'
node pvesh get /storage --output-format json | jq -e 'all(.[]; .storage | startswith("recover-") | not)'
node 'for file in /etc/pve/priv/storage/recover-*; do test ! -e "$file" || exit 1; done'
echo 'Verified agent recovery has no NIC, startup or temporary credentials'
# Only the test harness promotes the copy onto its empty, isolated bridge.
node qm set 402 --net0 "$saved_net" --name delphi --tags guest-delphi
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
