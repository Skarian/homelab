#!/usr/bin/env bash
set -euo pipefail
repo=$(cd "$(dirname "$0")/.." && pwd)
if [[ -z ${HOMELAB_WORKDIR:-} ]]; then
  HOMELAB_WORKDIR=$(mktemp -d)
  trap 'rm -rf -- "$HOMELAB_WORKDIR"' EXIT
  export HOMELAB_WORKDIR
fi
work=$HOMELAB_WORKDIR domain=${DOMAIN:-$(<"$repo/config/domain")}
tf=${TF_DIR:-$repo/terraform}
source "$repo/deploy/progress.sh"
report=${GITHUB_STEP_SUMMARY:-/dev/stderr}
commit=$(git -C "$repo" rev-parse HEAD)
enroll() { worker_request "$ENROLL_URL/$1" "${@:2}"; }
sync_alias() {
  local alias=$1 target=$node.$domain id record actual destination
  id=$(cloudflare "dns_records?type=CNAME&comment.exact=homelab-$node" |
    jq -er --arg target "$target" --arg owner "homelab-$node" '
      if .success != true or (.result | type) != "array" or (.result | length) > 1 or (.result_info.total_pages // 1) > 1 then error("Cannot identify host alias")
      elif .result == [] then ""
      elif .result[0] | .comment == $owner and .content == $target and .type == "CNAME"
        then .result[0].id else error("Unrelated host alias") end')
  if [[ -n $alias ]]; then
    destination=$(address_id "$alias.$domain" CNAME "homelab-$node")
    [[ -z $destination || $destination == "$id" ]] || { echo 'Inconsistent alias lookup' >&2; exit 1; }
    record=$(jq -nc --arg name "$alias.$domain" --arg target "$target" --arg owner "homelab-$node" '
      {type:"CNAME", name:$name, content:$target, comment:$owner, proxied:false, ttl:60}')
    cloudflare "dns_records${id:+/$id}" -X "$([[ -n $id ]] && echo PUT || echo POST)" --data "$record" |
      jq -er '.result.id' >/dev/null
    bash "$repo/deploy/wait-dns.sh" "$alias.$domain" "$address"
  elif [[ -n $id ]]; then
    cloudflare "dns_records/$id" -X DELETE | jq -e '.success' >/dev/null
  fi
  local wanted=${alias:-$node}
  actual=$(ssh -n -F "$work/ssh_config" "$node" "tailscale set --hostname=$wanted && tailscale status --json" |
    jq -er '.Self.DNSName | split(".")[0]')
  if [[ $actual != "$wanted" ]]; then
    log_event "WARNING: Tailscale reports $actual for $node, expected $wanted. Check for an old device before using the short name."
  fi
}
save() {
  local key="homelab-recovery/${TEST_HOST:+$TEST_HOST/}$1"
  progress "Saving R2 export $key"
  "$repo/enroll/node_modules/.bin/wrangler" r2 object put "$key" --file "$2" --remote
  if [[ -n ${TEST_HOST:-} ]]; then echo "$key" >> "$work/test-exports"; fi
}

desired=${HOSTS_FILE:-$repo/hosts.json}
jq -se -f "$repo/config/validate-hosts.jq" "$desired" >/dev/null
progress "Reading enrolled hosts and exporting enrollment records"
enroll hosts > "$work/records.json"
if [[ -n ${CREDENTIAL_ROTATION:-} ]]; then
  [[ -z ${TEST_HOST:-} && ${GITHUB_EVENT_NAME:-} == workflow_dispatch && -n ${RECOVERY_HASHES:-} ]]
  jq -e --slurpfile desired "$desired" '
    .hosts as $records | all($desired[0] | to_entries[];
      . as $host | $records[.key] | .name == $host.key and .state == "verified" and
      .generation == $host.value.generation and .address != null)' "$work/records.json" >/dev/null ||
    { echo "Finish pending enrollments before rotating the fleet" >&2; exit 1; }
fi
[[ -z ${PLATFORM_ROTATION:-} || ${PLATFORM_ROTATION:-} == "${CREDENTIAL_ROTATION:-}" ]]
enroll export > "$work/enroll-export.json"
save "enroll/$(date -u +%Y%m%dT%H%M%SZ).json" "$work/enroll-export.json"
jq -e .open "$work/records.json" > /dev/null || echo "Enrollment is closed until restored records are confirmed." >> "$report"

prepare_access() {
  local name=$1 address=$2 dir=$3
  mkdir -p "$dir"
  jq -er --arg h "$name" '.hosts[$h].ca' "$work/records.json" > "$dir/pve-ca.pem"
  jq -er --arg h "$name" --arg fqdn "$name.$domain" '
    .hosts[$h].host_keys | split("\n")[] | select(. != "") |
    $fqdn + " " + (split(" ")[0:2] | join(" "))' "$work/records.json" > "$dir/known_hosts"
  printf 'Host %s\n  HostName %s\n  HostKeyAlias %s.%s\n  User root\n' "$name" "$address" "$name" "$domain" > "$dir/ssh_config"
  # One lost connection must not end a Deploy. This retries before any command runs.
  printf 'Host *\n  ConnectTimeout 20\n  ConnectionAttempts 4\n  StrictHostKeyChecking yes\n  UserKnownHostsFile %s\n' "$dir/known_hosts" >> "$dir/ssh_config"
}

failed_host() {
  local reached=0 reason=
  ssh -n -F "$HOMELAB_SSH_CONFIG" -o BatchMode=yes -o ConnectTimeout=10 -o ConnectionAttempts=2 \
    -o ServerAliveInterval=5 -o ServerAliveCountMax=2 "$node" hostname -s > /dev/null 2>&1 || reached=$?
  # Only ssh itself exits 255, when it cannot connect or loses the host.
  if (( reached == 255 )); then
    reason=". $node does not answer over the network now. Check its power and connection, then deploy again"
  fi
  progress "$node failed at $(cat "$work/stage")$reason"
}

check_access() {
  local name=$1 address=$2 dir=$3 actual
  actual=$(ssh -n -F "$dir/ssh_config" -o BatchMode=yes "$name" hostname -s)
  [[ $actual == "$name" ]] || { echo "Wrong host identity for $name" >&2; exit 1; }
  private_request --noproxy '*' --resolve "$name.$domain:8006:$address" --cacert "$dir/pve-ca.pem" \
    "https://$name.$domain:8006/api2/json/access/domains" |
    jq -e --arg node "$name" 'if any(.data[]; .realm == "pam") then true
      else error("Proxmox on \($node) did not advertise the PAM realm") end' >/dev/null
}

configure_reports() {
  if [[ -z ${TEST_HOST:-} && ${LAB_MONITORING:-} =~ ^(true|false)$ ]]; then
    progress "Configuring host reports for $node"
    if [[ $LAB_MONITORING == true ]]; then
      generation=$(jq -er --arg h "$node" '.hosts[$h].generation' "$records")
      printf '%s' "${DEPLOY_TOKEN:?}:report:$node:$generation" | sha256sum |
        jq -R --arg url "${ENROLL_URL:?}/report/$node" --arg domain "$domain" --slurpfile platform "$work/platform.json" '
          {url:$url, token:split(" ")[0], platform:$platform[0],
           domain:(if env.LAB_DASHBOARDS=="true" then $domain else null end),
           sso:(env.LAB_SSO=="true"), bridge:(env.LAB_VM_BACKUP=="true")}' > "$work/report.json"
    fi
    ANSIBLE_CONFIG=$repo/proxmox/ansible.cfg ANSIBLE_SSH_ARGS="-o ConnectTimeout=60 -F $HOMELAB_SSH_CONFIG" \
      ansible-playbook -i "$HOMELAB_INVENTORY" "$repo/proxmox/health/configure.yml"
  fi
}

deploy_node() (
  set -e
  umask 077
  node=$1 address=$2 records=$work/records.json
  unset WORKLOAD_ONLY
  if grep -Fxq "$node" "$work/scoped"; then export WORKLOAD_ONLY=1; fi
  if [[ -z ${TEST_HOST:-} ]]; then
    work=$work/nodes/$node
    export HOMELAB_WORKDIR=$work TF_DATA_DIR=$work/terraform TF_CLI_ARGS_init="-backend-config=key=production/$node/terraform.tfstate"
  fi
  printf '[proxmox]\n%s ansible_host=%s\n' "$node" "$node" > "$work/inventory.ini"
  export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$node
  trap 'if (( $? )); then failed_host; fi' EXIT
  if [[ -n ${PLATFORM_ROTATION:-} ]]; then
    progress "Checking the emergency login on $node"
    # Only the trusted SSH endpoint sees the hashes. Recheck immediately
    # before chpasswd, including on retries that may already have succeeded.
    jq -er --arg node "$node" '.[$node] | (.previous // .hash), .hash' "$RECOVERY_HASHES" |
      ssh -F "$work/ssh_config" -o BatchMode=yes "$node" '
        set -eu
        read -r old
        read -r new
        current=$(getent shadow root | cut -d: -f2)
        if [ "$current" != "$new" ]; then
          [ "$current" = "$old" ]
          printf "root:%s\n" "$new" | chpasswd -e
        fi
        test "$(getent shadow root | cut -d: -f2)" = "$new"'
  fi
  if [[ -n ${CREDENTIAL_ROTATION:-} ]]; then
    # Rotation uses verified placements only. It must never bootstrap storage,
    # apply a pending Terraform plan or mark a workload commit deployed.
    progress "Checking credential consumers on $node"
    if [[ ${LAB_DASHBOARDS:-} == true ]] && jq -e 'length > 0' "$work/platform.json" >/dev/null; then
      bash "$repo/platform/prepare.sh"
    fi
    if [[ ${LAB_MONITORING:-} == true ]]; then configure_reports; fi
    check_access "$node" "$address" "$work"
    exit 0
  fi
  ROLLOUT=$(jq -nc --arg node "$node" --arg commit "$commit" '{hosts:[$node],commit:$commit,run:env.GITHUB_RUN_ID,attempt:env.GITHUB_RUN_ATTEMPT}')
  export ROLLOUT
  progress "Checking guest declarations for $node"
  if [[ -z ${TEST_HOST:-} && -f $tf/hosts/$node.tf ]]; then
    TF_DIR=$(mktemp -d "$work/root.XXXXXX")
    export TF_DIR
    cp "$tf"/*.tf "$tf/.terraform.lock.hcl" "$TF_DIR/"
    cp "$tf/hosts/$node.tf" "$TF_DIR/host.tf"
    tf=$TF_DIR
  fi
  if [[ -z ${WORKLOAD_ONLY:-} ]]; then
    progress "Configuring DNS for $node.$domain"
    publish_address "$node.$domain" "$address"
  fi
  if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted ]]; then
    printf '%s %s\n' "$address" "$node.$domain" | sudo tee -a /etc/hosts >/dev/null
  fi
  HOMELAB_GENERATION=$(jq -er --arg h "$node" '.hosts[$h].generation' "$records")
  export HOMELAB_GENERATION
  export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$node.$domain:8006/ TF_VAR_node_name=$node
  status=0
  "$repo/deploy/node.sh" || status=$?
  failed_stage=$(cat "$work/stage")
  if (( status )); then
    log_event "Deployment failed at $failed_stage (exit $status)"
    set +e
  fi
  (
    set -e
    progress "Exporting Terraform state"
    terraform -chdir="$tf" state pull > "$work/terraform.tfstate"
    save "terraform/$node/$(date -u +%Y%m%dT%H%M%SZ).tfstate" "$work/terraform.tfstate"
  )
  export_status=$?
  if (( status )); then
    log_event "Recovery export exited $export_status"
    echo "$failed_stage" > "$work/stage"
    exit "$status"
  fi

  configure_reports
  if (( verify_vms )); then
    progress "Rechecking access after deployment on $node"
    check_access "$node" "$address" "$work"
    progress "Verifying managed VMs on $node"
    bash "$repo/deploy/verify-vms.sh" "$tf" "$node"
  fi
  backups=false
  if [[ ${LAB_VM_BACKUP:-} == true ]]; then
    workload_count=$(ssh -n -F "$HOMELAB_SSH_CONFIG" "$node" \
      "pvesh get /nodes/$node/qemu --output-format json" |
      jq -er --slurpfile platform "$work/platform.json" '
        ($platform[0] | [.[]]) as $reserved |
        [.[] | select((.template // 0) == 0) |
          select((.tags == "homelab-restore" and .name == "restore-\(.vmid)" and .status == "stopped") | not) |
          select(.vmid as $id | ($reserved | index($id)) == null)] | length')
    if (( workload_count )); then backups='"vm"'; fi
  fi
  progress "Recording verified deployment on $node"
  enroll "verified/$node" -X POST --data "$(jq -nc --arg commit "$commit" --argjson backups "$backups" \
    '{commit:$commit,backups:$backups,attempt:env.GITHUB_RUN_ATTEMPT}')" > /dev/null
  if [[ -z ${TEST_HOST:-}${WORKLOAD_ONLY:-} ]]; then
    set +e
    (
      set -e
      alias=$(jq -r --arg n "$node" '.[$n].alias // empty' "$desired")
      sync_alias "$alias"
    )
    if (( $? )); then log_event "WARNING: Friendly name update failed for $node. Use $node.$domain and retry."; fi
  fi
)

# An enrollment dispatch normally runs the full fleet. A push that reaches
# a newly joined host first must also include its management VM.
register=false
if [[ ${LAB_PLATFORM:-} == true || ${LAB_VM_BACKUP:-} == true || ${LAB_DASHBOARDS:-} == true ]]; then
  register=$(jq -r --slurpfile declared "$desired" '
    any(.hosts | to_entries[]; .value.state == "joined" and .value.address and
      .value.generation == $declared[0][.key].generation)' "$work/records.json")
fi
unaffected() {
  local previous targets
  [[ ${GITHUB_EVENT_NAME:-} == push && $register == false ]] || return 1
  previous=$(jq -er --arg name "$name" --slurpfile desired "$desired" '.hosts[$name] |
    select(.name == $name and .address and .generation == $desired[0][$name].generation and
      .state == "verified" and .deployment.stage == "Verified" and .deployment.commit == .verified_commit) |
    .verified_commit' "$work/records.json") || return 1
  targets=$(bash "$repo/deploy/changed-targets.sh" "$previous") || return 1
  echo "$name" >> "$work/scoped"
  jq -e --arg name "$name" 'index($name) == null' <<<"$targets" >/dev/null
}

> "$work/skipped"
> "$work/scoped"
jq -r 'keys[]' "$desired" > "$work/desired.tsv"
while read -r name <&3; do
  if unaffected; then
    log_event "Skipping $name because only other hosts changed"
    echo "$name" >> "$work/skipped"
  fi
done 3< "$work/desired.tsv"
jq -r --slurpfile desired "$desired" --rawfile skipped "$work/skipped" --rawfile scoped "$work/scoped" -f "$repo/deploy/order-hosts.jq" \
  "$work/records.json" > "$work/hosts.tsv"
if [[ ! -s $work/hosts.tsv ]]; then log_event "No enrolled targets need deployment"; exit 0; fi

multiple=$(( $(wc -l < "$work/hosts.tsv") > 1 ))
if (( multiple )) && [[ -n ${TEST_HOST:-} ]]; then echo "A live trial uses a single host workspace" >&2; exit 1; fi
# Verify VMs before marking a host ready, also when it is the only target.
verify_vms=1
if [[ -n ${TEST_HOST:-} ]]; then
  verify_vms=0
  log_event "Skipping the managed VM check. The live trial tests its own guests."
fi

preflight() {
  local name=$1 address=$2 dir=$work/nodes/$1 expected installed
  if [[ -n ${TEST_HOST:-} ]]; then dir=$work; fi
  prepare_access "$name" "$address" "$dir"
  if [[ -n ${CREDENTIAL_ROTATION:-} ]]; then
    check_access "$name" "$address" "$dir"
    AWS_DEFAULT_REGION=auto aws s3api get-object --bucket homelab-state \
      --key "production/$name/terraform.tfstate" "$dir/placement-state" >/dev/null
    jq -e '.outputs.platform.value | select(type=="object" and
      all(to_entries[]; (.key=="management" and .value==9101) or (.key=="backup" and .value==9102)))' \
      "$dir/placement-state" > "$dir/platform.json"
    if [[ ${LAB_DASHBOARDS:-} == true ]]; then
      while read -r id; do
        ssh -n -F "$dir/ssh_config" "$name" "qm status $id" | grep -Fxq 'status: running' ||
          { echo 'Start the placed platform VMs before rotation.' >&2; exit 1; }
      done < <(jq -r '.[]' "$dir/platform.json")
    fi
  fi
  if (( verify_vms )); then
    progress "Checking access to $name before rollout"
    if [[ -z ${CREDENTIAL_ROTATION:-} ]]; then check_access "$name" "$address" "$dir"; fi
    HOMELAB_SSH_CONFIG=$dir/ssh_config HOMELAB_NODE=$name HOMELAB_WORKDIR=$dir \
      bash "$repo/deploy/verify-vms.sh" --before "$name"
  fi
  if [[ -n ${RECOVERY_HASHES:-} ]]; then
    expected=$(jq -er --arg node "$name" '.[$node].hash' "$RECOVERY_HASHES" | sha256sum)
    installed=$(ssh -n -F "$dir/ssh_config" -o BatchMode=yes "$name" 'getent shadow root | cut -d: -f2 | sha256sum')
    if [[ $installed != "$expected" && -n ${PLATFORM_ROTATION:-} ]]; then
      expected=$(jq -er --arg node "$name" '.[$node].previous' "$RECOVERY_HASHES" | sha256sum)
    fi
    [[ $installed == "$expected" ]] || { echo "Emergency login mismatch on $name" >&2; exit 1; }
  fi
}

record_result() {
  local name=$1 status=$2
  if (( status )); then
    failed=$status
    if [[ -z ${TEST_HOST:-} ]]; then cp "$work/nodes/$name/stage" "$work/stage"; fi
  fi
  echo "- $name at ${commit:0:12} exited $status" >> "$report"
}

failed=0
# Independent only when every selected host has a verified baseline and
# its entire outstanding diff consists of native, host-local VM roots.
if (( multiple )) && [[ -s $work/scoped ]] &&
    awk -F '\t' 'NR==FNR {seen[$1]=1; next} !($1 in seen) {exit 1}' "$work/scoped" "$work/hosts.tsv"; then
  log_event "Applying independent VM changes concurrently, one plan per host"
  declare -A jobs
  while read -r name address <&3; do
    mkdir -p "$work/nodes/$name"
    # SSH may switch inherited output descriptors to nonblocking mode.
    # Give each host private pipes so its peer can still start Ansible.
    # Keep the job PID and exit status on the deployment itself.
    (
      set -e
      export HOMELAB_WORKDIR=$work/nodes/$name
      export GITHUB_STEP_SUMMARY=$HOMELAB_WORKDIR/summary
      : > "$GITHUB_STEP_SUMMARY"
      progress "Preparing independent VM changes on $name"
      preflight "$name" "$address"
      deploy_node "$name" "$address"
    ) 3<&- > >(cat) 2> >(cat >&2) &
    jobs[$name]=$!
  done 3< "$work/hosts.tsv"
  while read -r name _ <&3; do
    status=0
    wait "${jobs[$name]}" || status=$?
    cat "$work/nodes/$name/summary" >> "$report"
    record_result "$name" "$status"
  done 3< "$work/hosts.tsv"
  if (( ! failed )); then progress "Verified all selected targets"; fi
  exit "$failed"
fi

(
  trap 'if (( $? )); then log_event "Access check failed for $name. All selected hosts remain untouched."; fi' EXIT
  while read -r name address <&3; do preflight "$name" "$address"; done 3< "$work/hosts.tsv"
)
if (( multiple )); then
  # Use the same live snapshots that protect against stops during bootstrap.
  # Keep an existing explicit preference for compatibility with older inventories.
  while read -r name address <&3; do
    jq -r --arg name "$name" --arg address "$address" --slurpfile desired "$desired" '
      [($desired[0][$name].canary_order // 1e16),
       (if any(.[]; .vmid == 9101 or .vmid == 9102) then 1 else 0 end),
       ([.[] | select(.status == "running")] | length), length, $name, $address] | @tsv' \
      "$work/nodes/$name/before-vms.json" || exit 1
  done 3< "$work/hosts.tsv" | LC_ALL=C sort -k1,1g -k2,2n -k3,3n -k4,4n -k5,5 | cut -f5- > "$work/ranked"
  [[ $(wc -l < "$work/hosts.tsv") == "$(wc -l < "$work/ranked")" ]]
  mv "$work/ranked" "$work/hosts.tsv"
  log_event "Rollout order: $(cut -f1 "$work/hosts.tsv" | paste -sd ' ')"
fi
while read -r name address <&3; do
  if (( failed )); then
    log_event "Skipping $name after a failed deployment. No changes attempted."
    continue
  fi
  set +e
  deploy_node "$name" "$address"
  status=$?
  set -e
  record_result "$name" "$status"
done 3< "$work/hosts.tsv"
if (( ! failed )); then progress "Verified all selected targets"; fi
exit "$failed"
