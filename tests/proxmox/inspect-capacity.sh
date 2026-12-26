#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $HOMELAB_NODE == trial-pve && $TF_VAR_pve_endpoint == https://127.0.0.1:* ]]
cd "$workdir"
mkdir audit
cp "$repo"/terraform/{versions.tf,provider.tf,.terraform.lock.hcl} "$fixture/inventory.tf" audit/
cd audit
export SSL_CERT_FILE=$workdir/ca-bundle.pem
terraform init -input=false -lockfile=readonly -no-color

cleanup_inspection() {
  local result=$?
  if [[ -n ${offline_vm:-} ]]; then node qm destroy 8800 || result=1; fi
  node pveum user delete inspector@pve || result=1
  if [[ -n ${usb_role:-} ]]; then node pveum role delete TrialUSB || result=1; fi
  exit "$result"
}
offline_vm= usb_role=
node pveum user add inspector@pve
trap cleanup_inspection EXIT
node pveum acl modify / --users inspector@pve --roles PVEAuditor
token=$(node pveum user token add inspector@pve read --privsep 0 --expire "$(($(date +%s) + 6 * 3600))" --output-format json)
TF_VAR_pve_api_token=$(jq -er '."full-tokenid" + "=" + .value' <<< "$token")
echo "::add-mask::${TF_VAR_pve_api_token#*=}"
export TF_VAR_pve_api_token
request() {
  printf 'Authorization: PVEAPIToken=%s\n' "$TF_VAR_pve_api_token" |
    curl -sS --cacert "$PVE_CA_FILE" -H @- "${TF_VAR_pve_endpoint%/}/api2/json/$1" "${@:2}"
}
read_api() { request "$1" --fail | jq -e '.data'; }
status() { request "$@" -o /dev/null -w '%{http_code}'; }
expect() {
  local wanted=$1 result
  shift
  result=$(status "$@")
  echo "$1 returned $result (expected $wanted)"
  [[ $result == "$wanted" ]]
}

node qm create 8800 --name offline --memory 256 --sockets 2 --cores 1 --scsi0 local:1,format=qcow2
offline_vm=true
terraform plan -input=false -out=inventory.plan -no-color > inventory.log
terraform show -json inventory.plan | jq -e '.planned_values.outputs.inventory.value' > inventory.json
read_api nodes/pve1/status > node.json
read_api nodes/pve1/storage > stores.json
read_api nodes/pve1/qemu/8800/config > stopped.json
read_api nodes/pve1/disks/lvmthin > thin.json
read_api nodes/pve1/hardware/pci | jq -e 'length > 0'
read_api nodes/pve1/disks/list | jq -e 'length > 0'
read_api nodes/pve1/network | jq -e 'any(.[]; .iface == "vmbr0")'
read_api 'cluster/resources?type=vm' > guests.json
id=$(jq -er '.[] | select(.name == "delphi").vmid' guests.json)
read_api "nodes/pve1/qemu/$id/config" > running.json
jq -e --slurpfile node node.json --slurpfile stores stores.json --arg id "$id" '
  .cpus == $node[0].cpuinfo.cpus and .memory == $node[0].memory.total and
  .stores.local > 0 and .stores.local == ($stores[0][] | select(.storage == "local").total) and
  .guests[$id] == "running" and .guests["8800"] == "stopped"' inventory.json
jq -e '(.memory | tonumber) == 256 and ((.cores | tonumber) * (.sockets | tonumber)) == 2 and (.scsi0 | contains("size=1G"))' stopped.json
jq -e --slurpfile config running.json '
  [.resource_changes[] | select(.type == "proxmox_virtual_environment_vm" and .index == "delphi") | .change.after] |
  length == 1 and (.[0] |
    .memory[0].dedicated == ($config[0].memory | tonumber) and .cpu[0].cores == ($config[0].cores | tonumber) and
    (.disk[0].size as $size | $config[0].scsi0 | contains("size=\($size)G")))' "$workdir/plan.json"
node lvs --reportformat json --units b --nosuffix -o vg_name,lv_name,lv_attr,lv_size,lv_metadata_size,data_percent,metadata_percent > lvs.json
jq -e --slurpfile lvs lvs.json '
  def agrees($total; $used; $percent):
    $total > 0 and $used >= 0 and $used <= $total and
    ((100 * $used / $total - ($percent | tonumber)) | fabs) <= 0.02;
  [$lvs[0].report[].lv[] | select(.lv_attr | startswith("t"))] as $pools |
  length > 0 and length == ($pools | length) and all(.[]; . as $api | any($pools[];
    .vg_name == $api.vg and .lv_name == $api.lv and
    (.lv_size | tonumber) == $api.lv_size and (.lv_metadata_size | tonumber) == $api.metadata_size and
    agrees($api.lv_size; $api.used; .data_percent) and
    agrees($api.metadata_size; $api.metadata_used; .metadata_percent)))' thin.json
echo 'Provider totals agree with the API. VM configurations include stopped allocations and thin pools expose data and metadata usage.'

expect 403 nodes/pve1/qemu/8800/config -X PUT --data memory=256
expect 403 cluster/options -X PUT --data keyboard=en-us
if [[ $(status nodes/pve1/hardware/usb) == 403 ]]; then
  node pveum role add TrialUSB --privs Sys.Modify
  usb_role=true
  node pveum acl modify / --users inspector@pve --roles TrialUSB --propagate 0
  read_api 'access/permissions?path=/' | jq -e '.["/"] | has("Sys.Modify")'
  read_api 'access/permissions?path=/nodes/pve1' | jq -e '.["/nodes/pve1"] | has("Sys.Modify") | not'
  expect 200 cluster/options -X PUT --data keyboard=en-us
  echo 'USB discovery requires a root-level privilege that also permits datacenter option changes.'
fi
read_api nodes/pve1/hardware/usb | jq -e 'type == "array"'
expect 403 nodes/pve1/network --data 'type=bridge&iface=vmbr99&autostart=0'
expect 403 nodes/pve1/qemu/8800/config -X PUT --data memory=256
echo 'VM configuration and node network writes refused.'
