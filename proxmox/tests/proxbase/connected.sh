#!/usr/bin/env bash
# One phase of the connected Proxbase test per workflow step; phases share $workdir.
set -euo pipefail
repo=$PWD
fixture="$repo/proxmox/tests/proxbase"
workdir="$RUNNER_TEMP/homelab-connected"
mkdir -p "$workdir"
export CONNECTED_WORKDIR="$workdir"
export ANSIBLE_CONFIG="$repo/proxmox/ansible.cfg"
export ANSIBLE_ROLES_PATH="$fixture/roles:$repo/proxmox/roles"
export TF_VAR_node_name=pve1 TF_VAR_template_vm_id=9001 TF_VAR_vm_name=connected-app
export TF_VAR_vm_datastore_id=local TF_VAR_bridge=vmbr0
export TF_VAR_ssh_public_key_path="$workdir/automation-key.pub"

load_credentials() {
  export TF_VAR_pve_api_token TF_VAR_pve_endpoint
  TF_VAR_pve_api_token=$(jq -r .token "$workdir/credentials.json")
  TF_VAR_pve_endpoint=$(jq -r .endpoint "$workdir/credentials.json")
  echo "::add-mask::${TF_VAR_pve_api_token#*=}"
}

guest_ip() {
  terraform output -json vm_ipv4_addresses | jq -er 'flatten | map(select(startswith("10.0.2."))) | first'
}

if [[ -f "$workdir/credentials.json" ]]; then load_credentials; fi

bootstrap() {
proxbase env trial --format json > "$workdir/proxbase.json"
ssh-keygen -q -t ed25519 -N '' -f "$workdir/automation-key"

python3 - <<'PY'
import json
import os
from pathlib import Path

work = Path(os.environ['CONNECTED_WORKDIR'])
env = json.loads((work / 'proxbase.json').read_text())
node = env['nodes'][0]
inventory = {'all': {'children': {'proxmox': {'hosts': {'pve1': {
    'ansible_host': node['sshHost'], 'ansible_port': node['sshPort'],
    'ansible_user': 'root', 'ansible_ssh_private_key_file': env['sshKey'],
    'pve_endpoint': env['endpoint'],
}}}}}}
(work / 'inventory.json').write_text(json.dumps(inventory))
(work / 'test-vars.json').write_text(json.dumps({
    'bootstrap_secrets_role': 'test_secrets',
    'bootstrap_public_key_path': str(work / 'automation-key.pub'),
    'bootstrap_credentials_path': str(work / 'credentials.json'),
}))
(work / 'ssh-config').write_text(f'''
Host trial-pve
  HostName {node['sshHost']}
  Port {node['sshPort']}
  User terraform
Host *
  IdentityFile {work / 'automation-key'}
  IdentitiesOnly yes
  StrictHostKeyChecking no
  UserKnownHostsFile /dev/null
''')
PY

bootstrap=(ansible-playbook -i "$workdir/inventory.json"
  -e "@$repo/proxmox/inventories/group_vars/proxmox.yml"
  -e "@$workdir/test-vars.json" "$repo/proxmox/playbooks/bootstrap-proxmox.yml")
"${bootstrap[@]}"
cp "$workdir/credentials.json" "$workdir/credentials-before.json"
"${bootstrap[@]}"
# The second run must keep the token it created, then both credentials must work.
cmp "$workdir/credentials-before.json" "$workdir/credentials.json"
ssh -F "$workdir/ssh-config" trial-pve 'test "$(id -un)" = terraform'
load_credentials
curl -fsS --cacert "$(jq -r .caCert "$workdir/proxbase.json")" \
  -H "Authorization: PVEAPIToken=$TF_VAR_pve_api_token" \
  "${TF_VAR_pve_endpoint}api2/json/nodes" | jq -e '.data | length == 1'
}

template() {
proxbase cp "$fixture/prepare-template.sh" trial:pve1:/tmp/prepare-template.sh
proxbase ssh trial pve1 -- bash /tmp/prepare-template.sh
}

provision() {
mkdir "$workdir/terraform"
cp "$repo"/terraform/*.tf "$workdir/terraform/"
cd "$workdir/terraform"
terraform init -no-color
# Record the guest's serial console; the workflow prints it only if a step fails.
proxbase cp "$fixture/serial-console.py" trial:pve1:/tmp/serial-console.py
proxbase ssh trial pve1 -- python3 /tmp/serial-console.py > "$workdir/guest-console.log" 2>&1 &
console_pid=$!
trap 'kill "$console_pid" 2>/dev/null || true' EXIT
terraform apply -auto-approve -no-color
kill "$console_pid" 2>/dev/null || true
trap - EXIT
ip=$(guest_ip)
terraform plan -detailed-exitcode -no-color
cat >> "$workdir/ssh-config" <<EOF
Host trial-guest
  HostName $ip
  User debian
  ProxyJump trial-pve
EOF
ansible all -i trial-guest, -u debian --ssh-common-args "-F $workdir/ssh-config" \
  -m ansible.builtin.wait_for_connection
ssh -F "$workdir/ssh-config" trial-guest 'sudo cloud-init status --wait'
}

app() {
cd "$workdir/terraform"
ip=$(guest_ip)
cat > "$workdir/app-inventory.ini" <<EOF
[app]
trial-guest ansible_user=debian ansible_ssh_common_args="-F $workdir/ssh-config"
EOF
deploy=(ansible-playbook -i "$workdir/app-inventory.ini" "$fixture/app.yml")
check=(ssh -F "$workdir/ssh-config" trial-pve python3 - "$ip")
record="persistent-record-$GITHUB_RUN_ID"
echo '::group::Deploy application v1 and write a database record over HTTP'
"${deploy[@]}" -e app_version=v1
"${check[@]}" v1 "$record" write < "$fixture/check-app.py"
echo '::endgroup::'
echo '::group::Deploy application v2 and read the same database record over HTTP'
"${deploy[@]}" -e app_version=v2
"${check[@]}" v2 "$record" read < "$fixture/check-app.py"
echo '::endgroup::'
terraform plan -detailed-exitcode -no-color
}

destroy() {
cd "$workdir/terraform"
terraform destroy -auto-approve -no-color
test -z "$(terraform state list)"
}

case "${1:-}" in
  bootstrap|template|provision|app|destroy) "$1" ;;
  *) echo "Usage: $0 bootstrap|template|provision|app|destroy" >&2; exit 2 ;;
esac
