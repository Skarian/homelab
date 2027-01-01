#!/usr/bin/env bash
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{deploy,config,enroll/node_modules/.bin}
cp config/validate-hosts.jq "$tmp/config/"
cp deploy/changed-targets.sh deploy/order-hosts.jq deploy/{hosts,progress,dns,wait-dns,verify-vms}.sh "$tmp/deploy/"
cp deploy/run.sh "$tmp/deploy/"
cp deploy/diagnostics.py "$tmp/deploy/"
cp enroll/wrangler.jsonc "$tmp/enroll/"
cd "$tmp"
unset DOMAIN LAB_MONITORING LAB_PLATFORM LAB_VM_BACKUP LAB_DASHBOARDS
echo lab.test > config/domain
jq -se -f config/validate-hosts.jq <<< '{"first":{"generation":2,"replace_generation":1}}'
jq -se -f config/validate-hosts.jq --args terraform/hosts/first.tf <<< '{"first":{"generation":1}}'
if jq -se -f config/validate-hosts.jq --args terraform/hosts/missing.tf <<< '{"first":{"generation":1}}'; then exit 1; fi
if jq -se -f config/validate-hosts.jq --args terraform/hosts/first.tf <<< '{"first":{"generation":1,"guests":{"vm":{}}}}'; then exit 1; fi
echo '{"first":{"generation":1,"guests":{"vm":{"app":"site"}}}}' > previous.json
if jq -se --slurpfile previous previous.json -f config/validate-hosts.jq --args terraform/hosts/first.tf <<< '{"first":{"generation":1}}'; then exit 1; fi
if jq -se --slurpfile previous previous.json -f config/validate-hosts.jq <<< '{}'; then exit 1; fi
for invalid in '{}' '{"generation":0}' '{"generation":1.5}' '{"generation":3,"replace_generation":1}' \
    '{"generation":1,"guests":{}}' '{"generation":1,"initialize_backup":false}'; do
  if jq -se -f config/validate-hosts.jq <<< "{\"first\":$invalid}"; then exit 1; fi
done
export tmp HOMELAB_WORKDIR=$tmp GITHUB_STEP_SUMMARY=$tmp/summary ENROLL_URL=https://example.invalid DEPLOY_TOKEN=fake
export CLOUDFLARE_API_TOKEN=fake CLOUDFLARE_ZONE_ID=fake
git() { echo test-commit; }
terraform() {
  if [[ $* == *' show -json'* && -n ${sample_vm:-} && $HOMELAB_NODE == first ]]; then
    echo '{"values":{"root_module":{"child_modules":[{"resources":[{"address":"module.vm.example[0]",
      "values":{"node_name":"first","vm_id":321,"name":"data","agent":[{"enabled":true}]}}]}]}}}'
  else echo '{}'; fi
}
sudo() { [[ $* == 'tee -a /etc/hosts' ]] && cat >> pinned; }
export RUNNER_ENVIRONMENT=github-hosted
getent() {
  if [[ $2 == retry.* ]]; then
    echo lookup >> lookups
    case $(wc -l < lookups) in
      1) return 2 ;;
      2) echo '127.0.0.2 STREAM'; return ;;
    esac
  fi
  echo '127.0.0.1 STREAM'
}
curl() {
  case "$*" in
    *:8006/api2/json/access/domains)
      if [[ $* == *"https://${nopam:-none}.lab.test:"* ]]; then echo '{"data":[]}'; else echo '{"data":[{"realm":"pam"}]}'; fi ;;
    */hosts) jq '{hosts:map_values(. + {address:"127.0.0.1",host_keys:"key",ca:"ca",state:(.state // "joined")})}' records.json.in ;;
    *dns_records\?type=CNAME*) echo "${aliases:-[]}" | jq '{success:true,result:.}' ;;
    *dns_records\?name.exact=second.*) echo "${addresses:-[]}" | jq '{success:true,result:.}' ;;
    *dns_records\?*) echo "${alias_destination:-[]}" | jq '{success:true,result:.}' ;;
    *dns_records*) echo "$*" >> dns; echo '{"success":true,"result":{"id":"fake"}}' ;;
    */verified/*) echo "$*" >> verified ;;
    */progress*) cat >> events ;;
  esac
}
dig() { echo 'lab.test. 240 IN SOA ns.example.org. admin.example.org. 1 2 3 4 300'; }
ssh() {
  echo "$*" >> ssh.log
  if [[ $* == *"qm guest cmd 321 ping" ]]; then
    if [[ $sample_vm == broken-agent ]]; then SECONDS=$((SECONDS+200)); return 1; fi
    return 0
  fi
  if [[ $* == *"/nodes/first/qemu --full 1"* ]]; then
    case ${sample_vm:-} in
      before-plan)
        if [[ -s $tmp/plans ]]; then echo '[{"vmid":321,"name":"data","status":"stopped","qmpstatus":"stopped"}]'
        else echo '[{"vmid":321,"name":"data","status":"running","qmpstatus":"running"}]'; fi ;;
      missing) echo '[]' ;;
      renamed) echo '[{"vmid":321,"name":"other","status":"running","qmpstatus":"running"}]' ;;
      paused) echo '[{"vmid":321,"name":"data","status":"running","qmpstatus":"paused"}]' ;;
      stopped|after-plan) echo '[{"vmid":321,"name":"data","status":"stopped","qmpstatus":"stopped"}]' ;;
      *) echo '[{"vmid":321,"name":"data","status":"running","qmpstatus":"running"}]' ;;
    esac
    return
  fi
  if [[ $* == *"pvesh get /nodes/"* ]]; then
    if [[ $* == *"/nodes/second/"* ]]; then echo '[{"vmid":101,"status":"stopped"}]'
    else echo '[{"vmid":9101},{"vmid":9003,"template":1}]'; fi
    return
  fi
  if [[ $* == *'chpasswd -e'* ]]; then
    [[ $(cat) == $'installed\nreplacement' ]] || return 1
    echo changed >> rotations
    return
  fi
  if [[ $* == *"getent shadow root"* ]]; then echo "installed" | sha256sum; return; fi
  if [[ $* == *" hostname -s" ]]; then
    local host=${@: -3:1}
    if [[ $host == "${offline:-}" ]]; then return 255; fi
    if [[ $host == "${lost:-}" && -s $tmp/plans ]]; then return 255; fi
    if [[ $host == "${wrong:-}" ]]; then echo unexpected; return; fi
    echo "$host"
    return
  fi
  local wanted=${!#}
  wanted=${wanted##*--hostname=}
  printf '{"Self":{"DNSName":"%s.example.ts.net."}}\n' "${assigned:-${wanted%% *}}"
}
export -f git terraform curl getent dig sudo ssh
ln -s /bin/true enroll/node_modules/.bin/wrangler
cat > deploy/node.sh <<'EOF'
#!/usr/bin/env bash
[[ -s $HOMELAB_SSH_CONFIG && -s $HOMELAB_INVENTORY && -s $PVE_CA_FILE ]] || exit 1
[[ $TF_VAR_node_name == "$HOMELAB_NODE" && $TF_VAR_pve_endpoint == "https://$HOMELAB_NODE.lab.test:8006/" ]] || exit 1
grep -Fxq "127.0.0.1 $HOMELAB_NODE.lab.test" "$tmp/pinned" || exit 1
echo '{"management":9101}' > "$HOMELAB_WORKDIR/platform.json"
if [[ -n ${sample_vm:-} && $HOMELAB_NODE == first ]]; then
  jq -n --arg test "$sample_vm" '{resource_changes:[{
    mode:"managed", type:"proxmox_virtual_environment_vm", address:"module.vm.example[0]",
    change:{actions:(if $test=="new" then ["create"] else ["no-op"] end),
      after:{started:($test!="stopped" and $test!="before-plan"),name:"data",
             vm_id:(if $test=="new" then null elif $test=="wrong-id" then 123 else 321 end)}}}]}' > "$HOMELAB_WORKDIR/plan.json"
else echo '{"resource_changes":[]}' > "$HOMELAB_WORKDIR/plan.json"; fi
[[ $# == 0 && ! -v TF_VAR_guests && ! -v RCLONE_DRIVE_CONFIG ]] || exit 1
echo "$TF_CLI_ARGS_init" >> "$tmp/plans"
if [[ -n ${barrier:-} ]]; then
  [[ $WORKLOAD_ONLY == 1 ]] || exit 2
  # Model a child changing the file status flags while its peer starts
  # Ansible. Both output streams must remain blocking on the second host.
  if [[ $HOMELAB_NODE == first ]]; then
    python3 -c 'import os; os.set_blocking(1, False); os.set_blocking(2, False)' || exit 4
  fi
  touch "$tmp/in-flight-$HOMELAB_NODE"
  until [[ -e $tmp/in-flight-first && -e $tmp/in-flight-second ]]; do
    if (( SECONDS > 12 )); then echo "VM jobs did not overlap" >&2; exit 3; fi
    sleep 0.1
  done
  if [[ $HOMELAB_NODE == second ]]; then
    python3 -c 'import os, sys; sys.exit(0 if all(os.get_blocking(fd) for fd in (1, 2)) else "Shared nonblocking output")' || exit 5
  fi
fi
if [[ -f $tmp/terraform/hosts/$HOMELAB_NODE.tf ]]; then
  cmp "$tmp/terraform/hosts/$HOMELAB_NODE.tf" "$TF_DIR/host.tf" || exit 1
  [[ -f $TF_DIR/.terraform.lock.hcl && -f $TF_DIR/backend.tf && ! -d $TF_DIR/hosts ]] || exit 1
  echo "$HOMELAB_NODE" >> "$tmp/native"
  echo "${WORKLOAD_ONLY:-full}" > "$tmp/scope"
fi
[[ $HOMELAB_NODE == second || ${success:-} == true ]]
EOF
chmod +x deploy/node.sh
(
  unset HOMELAB_WORKDIR
  export TMPDIR="$tmp/laptop"
  mkdir "$TMPDIR"
  echo '{}' > records.json.in
  echo '{}' > hosts.json
  bash deploy/hosts.sh
  rmdir "$TMPDIR"
  mkdir "$TMPDIR"
  echo '{"first":{"generation":0}}' > hosts.json
  if bash deploy/hosts.sh; then exit 1; fi
  rmdir "$TMPDIR"
)
echo '{"first":{"name":"first","generation":1},"second":{"name":"second","generation":1}}' > records.json.in
echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":1}}' > hosts.json
for invalid in '.first.canary_order=0' '.second.canary_order=1' '.first.canary_order="first"'; do
  jq "$invalid" hosts.json > invalid.json
  if HOSTS_FILE=$tmp/invalid.json bash deploy/hosts.sh; then exit 1; fi
done
if wrong=second bash deploy/hosts.sh 2>refusal; then exit 1; fi
grep -F 'Wrong host identity for second' refusal
if nopam=first bash deploy/hosts.sh 2>refusal; then exit 1; fi
grep -q 'Proxmox on first did not advertise the PAM realm' refusal
echo '{"first":{"hash":"installed"},"second":{"hash":"changed"}}' > check-login.json
if RECOVERY_HASHES=$tmp/check-login.json bash deploy/hosts.sh 2>refusal; then exit 1; fi
grep -F 'Emergency login mismatch on second' refusal
test ! -s plans
(
  aws() {
    [[ $* == 's3api get-object --bucket homelab-state --key production/'* ]] || return 1
    echo '{"outputs":{"platform":{"value":{}}}}' > "${!#}"
  }
  export -f aws
  export GITHUB_EVENT_NAME=workflow_dispatch CREDENTIAL_ROTATION=authorized PLATFORM_ROTATION=authorized
  export RECOVERY_HASHES=$tmp/rotation.json
  jq 'map_values({hash:"replacement", previous:"installed"})' hosts.json > "$RECOVERY_HASHES"
  if bash deploy/hosts.sh 2>refusal; then exit 1; fi
  grep -F 'Finish pending enrollments' refusal
  cp records.json.in before-rotation
  jq 'map_values(.state="verified")' before-rotation > records.json.in
  if offline=second bash deploy/hosts.sh; then exit 1; fi
  test ! -s rotations
  bash deploy/hosts.sh
  test "$(wc -l < rotations)" = 2
  test ! -s plans
  test ! -s verified
  test ! -s dns
  mv before-rotation records.json.in
)
(
  # A predeclared first guest has no other host to protect with a canary,
  # but still needs a working agent before enrollment is marked verified.
  jq 'del(.second)' hosts.json > first-only.json
  mkdir -p terraform/hosts
  touch terraform/hosts/first.tf terraform/{backend.tf,.terraform.lock.hcl}
  export HOSTS_FILE=$tmp/first-only.json success=true
  : > verified
  if sample_vm=broken-agent bash deploy/hosts.sh 2>refusal; then exit 1; fi
  grep -F 'VM 321 guest agent did not respond' refusal
  test ! -s verified
  sample_vm=new bash deploy/hosts.sh
  grep -F '/verified/first' verified
  grep -F 'qm guest cmd 321 ping' ssh.log
  rm terraform/hosts/first.tf
  : > verified
  : > plans
  : > native
  : > dns
)
(
  cp records.json.in saved.json
  jq '.second.backup={lastSuccess:"legacy"}' saved.json > records.json.in
  if success=true bash deploy/hosts.sh 2>refusal; then exit 1; fi
  grep -F 'Hand off managed applications' refusal
  test ! -s plans
  # A retired key may remain in the ledger to prevent NIC reuse.
  jq '.second.backup={kind:"vm"} | .retired={name:"retired",generation:1,backup:{lastSuccess:"legacy"}}' saved.json > records.json.in
  success=true LAB_VM_BACKUP=true bash deploy/hosts.sh
  grep -F '/verified/first' verified | grep -F '"backups":false'
  grep -F '/verified/second' verified | grep -F '"backups":"vm"'
  mv saved.json records.json.in
  : > plans
  : > verified
  : > dns
)
(
  jq '.third=.second | .third.name="third"' records.json.in > three.json
  cp records.json.in original.json
  mv three.json records.json.in
  jq '.third=.second | .first.generation=2' hosts.json > invalid.json
  if HOSTS_FILE=$tmp/invalid.json bash deploy/hosts.sh 2> refusal; then exit 1; fi
  grep -F 'Designated first host first is not enrolled at the requested generation' refusal
  mv original.json records.json.in
)
for host in first second; do
  if offline=$host bash deploy/hosts.sh; then exit 1; fi
  grep -F "Access check failed for $host. All selected hosts remain untouched." summary
done
test ! -s plans
test ! -s dns
if bash deploy/hosts.sh; then exit 1; fi
grep -Fx -- '-backend-config=key=production/first/terraform.tfstate' plans
test "$(wc -l < plans)" = 1
test ! -s verified
grep -F 'Skipping second after a failed deployment' summary
grep -F '"hosts":["first"]' events | grep 'first failed at'
grep -F 'first failed at' stage
if grep -F 'does not answer' stage; then exit 1; fi
: > plans
if lost=first success=true bash deploy/hosts.sh; then exit 1; fi
grep -F 'first does not answer over the network now' stage
test "$(wc -l < plans)" = 1
test ! -s verified
: > plans
(
  export success=true
  for scenario in missing renamed paused before-plan after-plan wrong-id broken-agent; do
    if sample_vm=$scenario bash deploy/hosts.sh 2> refusal; then exit 1; fi
    grep -F 'first failed at Verifying managed VMs on first' stage
    if [[ $scenario == before-plan ]]; then grep -F 'stopped between preflight and planning' refusal; fi
    if [[ $scenario == paused ]]; then grep -F 'VM 321 expected running, got status running and QMP paused' refusal; fi
    if [[ $scenario == renamed ]]; then grep -F 'name differs from plan' refusal; fi
    if [[ $scenario == missing ]]; then grep -F 'expected one live entry, got 0' refusal; fi
    test "$(wc -l < plans)" = 1
    test ! -s verified
    : > plans
  done
  grep -F 'VM 321 guest agent did not respond' refusal
  for scenario in stopped new running; do
    : > ssh.log
    sample_vm=$scenario bash deploy/hosts.sh
    if [[ $scenario == stopped ]]; then
      if grep -F 'guest cmd' ssh.log; then exit 1; fi
      grep -F 'first has stopped VMs. Their health is unknown.' summary
    else grep -F 'qm guest cmd 321 ping' ssh.log; fi
    test "$(wc -l < verified)" = 2
    : > plans
    : > verified
  done
)
jq '.second.canary_order=1 | .first.canary_order=2' hosts.json > retry.json
(
  ansible-playbook() {
    [[ $* == "-i $HOMELAB_INVENTORY $tmp/proxmox/health/configure.yml" ]] || return 1
    [[ $(stat -c %a "$HOMELAB_WORKDIR/report.json") == 600 ]] || return 1
    local token
    token=$(printf 'fake:report:%s:1' "$HOMELAB_NODE" | sha256sum | cut -d' ' -f1)
    jq -e --arg t "$token" '.token == $t and .url == (env.ENROLL_URL + "/report/" + env.HOMELAB_NODE) and
      .platform == {management:9101} and .domain == "lab.test" and .sso and (.bridge | not)' \
      "$HOMELAB_WORKDIR/report.json" || return 1
    echo "$HOMELAB_NODE" >> reported
  }
  export -f ansible-playbook
  LAB_MONITORING=true LAB_DASHBOARDS=true LAB_SSO=true HOSTS_FILE=$tmp/retry.json success=true bash deploy/hosts.sh
  diff -u <(printf 'second\nfirst\n') reported
)
head -1 plans | grep -Fx -- '-backend-config=key=production/second/terraform.tfstate'
test "$(wc -l < verified)" = 2
grep -q '/verified/second' verified
(
  mkdir -p terraform/hosts
  touch terraform/{backend.tf,.terraform.lock.hcl}
  echo 'locals { name = "delphi" }' > terraform/hosts/first.tf
  echo 'locals { name = "other" }' > terraform/hosts/second.tf
  jq '.first.guests = {vm:{}}' hosts.json > mixed.json
  export HOMELAB_WORKDIR=$tmp/fresh GITHUB_STEP_SUMMARY=$tmp/fresh/summary
  mkdir "$HOMELAB_WORKDIR"
  if HOSTS_FILE=$tmp/mixed.json bash deploy/hosts.sh >conflict 2>&1; then exit 1; fi
  grep -F 'Move VM declarations' conflict
  test ! -s native
  rm terraform/hosts/{first,second}.tf
)
(
  cp records.json.in original.json
  jq '.third=.second | .third.name="third"' original.json > records.json.in
  jq '.third={generation:1}' hosts.json > three.json
  jq '{hosts:map_values(.address="127.0.0.1")}' records.json.in > ready.json
  jq -r --slurpfile desired three.json --arg skipped '' -f deploy/order-hosts.jq ready.json > order
  test "$(cut -f1 order | paste -sd ' ')" = 'first second third'
  jq 'del(.first.canary_order) | .third.canary_order=1' three.json > canary.json
  mv plans before
  if HOSTS_FILE=$tmp/canary.json bash deploy/hosts.sh; then exit 1; fi
  test "$(cut -f1 hosts.tsv | paste -sd ' ')" = 'third second first'
  test "$(wc -l < plans)" = 1
  grep -F 'production/third/' plans
  # No canary setting is needed. Pick the host with no running VMs
  # ahead of the busier first node and the platform node.
  jq 'del(.first.canary_order)' three.json > auto.json
  : > plans
  HOSTS_FILE=$tmp/auto.json success=true bash deploy/hosts.sh
  test "$(cut -f1 hosts.tsv | paste -sd ' ')" = 'second first third'
  test "$(wc -l < plans)" = 3
  mv before plans
  mv original.json records.json.in
)
dig() { echo 'retry.lab.test. 59 IN A 127.0.0.2'; }
: > lookups
bash deploy/wait-dns.sh retry.lab.test 127.0.0.1 0

(
  # Trials test their own guests. The run says that this check was skipped.
  echo '{"second":{"generation":1}}' > trial.json
  mkdir "$tmp/trial"
  : > verified
  export HOMELAB_COMMAND=0123456789ab GITHUB_RUN_ID=77 GITHUB_RUN_ATTEMPT=3
  HOSTS_FILE=$tmp/trial.json TEST_HOST=lab-1-1 HOMELAB_WORKDIR=$tmp/trial bash deploy/hosts.sh > trial.log
  grep -F 'Skipping the managed VM check' trial.log
  grep -F 'X-Homelab-Command: 0123456789ab' verified | grep -F '"attempt":"3"'
  tail -1 events | jq -e '.run == "77" and .attempt == "3"'
  : > verified
  HOMELAB_COMMAND='bad value' HOSTS_FILE=$tmp/trial.json bash deploy/hosts.sh > trial.log
  if grep -F 'X-Homelab-Command' verified; then exit 1; fi
  if grep -F 'Skipping the managed VM check' trial.log; then exit 1; fi
  : > verified
  : > plans
  : > dns
)
echo '{"second":{"generation":1,"alias":"delphi"}}' > hosts.json
for conflict in '[{"id":"manual","name":"second.lab.test","type":"A"}]' \
  '[{"id":"v6","name":"second.lab.test","type":"AAAA"}]' \
  '[{"id":"other","name":"second.lab.test","type":"CNAME"}]' \
  '[{"id":"ours","name":"second.lab.test","type":"A","comment":"second.lab.test"},{"id":"second","type":"A"}]'; do
  count=$(wc -l < dns)
  if addresses=$conflict bash deploy/hosts.sh >conflict 2>&1; then exit 1; fi
  grep -F 'Unrelated or conflicting DNS record for second.lab.test' conflict
  test "$(wc -l < dns)" = "$count"
done
addresses='[{"id":"ours-a","name":"second.lab.test","type":"A","comment":"second.lab.test"},{"type":"TXT"}]' \
  alias_destination='[{"id":"other","name":"delphi.lab.test","type":"A"}]' bash deploy/hosts.sh
grep -F 'dns_records/ours-a -X PUT' dns | grep -F '"comment":"second.lab.test"'
if grep -F 'delphi.lab.test' dns; then exit 1; fi
bash deploy/hosts.sh
grep -F 'dns_records -X POST' dns | grep -F 'delphi.lab.test'
export aliases='[{"id":"ours","name":"delphi.lab.test","content":"second.lab.test","comment":"homelab-second","type":"CNAME"}]'
sed -i s/delphi/ithaca/ hosts.json
bash deploy/hosts.sh
grep -F 'dns_records/ours -X PUT' dns | grep -F 'ithaca.lab.test'
grep -F 'second tailscale set --hostname=ithaca' ssh.log
tail -1 verified | grep /verified/second
test "$(tail -2 plans | sort -u)" = '-backend-config=key=production/second/terraform.tfstate'
if grep -F 'Tailscale reports' summary; then exit 1; fi
assigned=ithaca-1 bash deploy/hosts.sh
grep -F 'Tailscale reports ithaca-1 for second, expected ithaca' summary
: > verified
aliases='[{"id":"manual"}]' bash deploy/hosts.sh
grep -F 'Friendly name update failed for second' summary
grep /verified/second verified
if grep -F 'dns_records/manual' dns; then exit 1; fi
echo '{"second":{"generation":1}}' > hosts.json
bash deploy/hosts.sh
grep -F 'dns_records/ours -X DELETE' dns
: > ssh.log
aliases='[]' bash deploy/hosts.sh
tail -1 ssh.log | grep -F 'second tailscale set --hostname=second'
for bad in second 'bad.name' 'bad-' '' home backup enroll trial; do
  jq -n --arg a "$bad" '{second:{generation:1,alias:$a}}' > hosts.json
  if bash deploy/hosts.sh; then exit 1; fi
done
if jq -se -f config/validate-hosts.jq <<< '{"home":{"generation":1}}'; then exit 1; fi

(
  unset -f git
  git init -q
  echo 'locals { size = 20 }' > terraform/hosts/second.tf
  git add terraform/hosts/second.tf
  git -c user.name=test -c user.email=test@example.invalid commit -qm initial
  base=$(git rev-parse HEAD)
  jq --arg rev "$base" 'map_values(. + {state:"verified",verified_commit:$rev,
    deployment:{commit:$rev,stage:"Verified"}})' records.json.in > verified.json
  cp verified.json records.json.in
  if bash deploy/changed-targets.sh "$base"; then exit 1; fi
  touch README.md
  git add README.md
  git -c user.name=test -c user.email=test@example.invalid commit -qm docs
  if bash deploy/changed-targets.sh "$base"; then exit 1; fi
  echo '{}' > config/tunnels.json
  git add config/tunnels.json
  git -c user.name=test -c user.email=test@example.invalid commit -qm tunnel
  bash deploy/changed-targets.sh "$base" | jq -e '. == []'
  echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":1}}' > hosts.json
  : > plans
  GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test ! -s plans
  echo 'locals { size = 24 }' > terraform/hosts/second.tf
  git -c user.name=test -c user.email=test@example.invalid commit -qam update
  bash deploy/changed-targets.sh "$base" | jq -e '. == ["second"]'
  : > plans
  GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 1
  grep -F 'production/second/' plans
  jq '.first.generation=2' hosts.json > pending.json
  : > plans
  HOSTS_FILE=$tmp/pending.json GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 1
  grep -F 'production/second/' plans
  (
    jq '.third=.second | .third.name="third" | .third.deployment.stage="Failed"' verified.json > records.json.in
    jq '.third=.second' hosts.json > subset.json
    export HOSTS_FILE=$tmp/subset.json GITHUB_EVENT_NAME=push
    : > plans
    success=true bash deploy/hosts.sh
    head -1 plans | grep -F 'production/second/'
    tail -1 plans | grep -F 'production/third/'
    test "$(wc -l < plans)" = 2
    : > plans
    jq '.third.canary_order=2' subset.json > alternate.json
    HOSTS_FILE=$tmp/alternate.json success=true bash deploy/hosts.sh
    head -1 plans | grep -F 'production/third/'
    tail -1 plans | grep -F 'production/second/'
    test "$(wc -l < plans)" = 2
  )
  jq '.first.deployment.stage="Failed"' verified.json > records.json.in
  : > plans
  success=true GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2
  jq '.second.state="joined"' verified.json > records.json.in
  : > plans
  LAB_PLATFORM=true success=true GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2
  test ! -s scoped
  cp verified.json records.json.in
  : > plans
  success=true GITHUB_EVENT_NAME=workflow_dispatch bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2
  (
    previous=$(git rev-parse HEAD)
    jq --arg rev "$previous" 'map_values(.verified_commit = $rev | .deployment.commit = $rev)' verified.json > records.json.in
    echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":1}}' > hosts.json
    echo 'locals { name = "delphi" }' > terraform/hosts/first.tf
    git add terraform/hosts/first.tf
    git -c user.name=test -c user.email=test@example.invalid commit -qm delphi
    bash deploy/changed-targets.sh "$previous" | jq -e '. == ["first"]'
    bash deploy/changed-targets.sh "$base" | jq -e '. == ["first","second"]'
    : > plans
    : > native
    success=true GITHUB_EVENT_NAME=push bash deploy/hosts.sh
    test "$(cat native)" = first
    test "$(cat scope)" = 1
    test "$(wc -l < plans)" = 1
    # One selected host gets the same VM check as a fleet rollout.
    : > verified
    if sample_vm=broken-agent success=true GITHUB_EVENT_NAME=push bash deploy/hosts.sh 2> refusal; then exit 1; fi
    grep -F 'VM 321 guest agent did not respond' refusal
    test ! -s verified
    cp verified.json records.json.in
    : > plans
    : > verified
    : > dns
    # Contain the simulated flag change even if isolation regresses.
    barrier=1 success=true GITHUB_EVENT_NAME=push bash deploy/hosts.sh > concurrent.log 2>&1 ||
      { cat concurrent.log >&2; exit 1; }
    test "$(wc -l < plans)" = 2
    test "$(wc -l < verified)" = 2
    test ! -s dns
    grep -F 'Applying independent VM changes concurrently' summary
    # Failure during one apply or even during its access check cannot
    # prevent the other independently scoped host from deploying.
    for cause in apply access; do
      : > plans
      : > verified
      if [[ $cause == access ]]; then export offline=first; fi
      if GITHUB_EVENT_NAME=push bash deploy/hosts.sh; then exit 1; fi
      unset offline
      grep -F 'production/second/' plans
      grep -F '/verified/second' verified
      test "$(wc -l < verified)" = 1
      if [[ $cause == apply ]]; then test "$(wc -l < plans)" = 2
      else test "$(wc -l < plans)" = 1; fi
    done
    git mv terraform/hosts/{first,third}.tf
    git -c user.name=test -c user.email=test@example.invalid commit -qm rename
    bash deploy/changed-targets.sh "$(git rev-parse HEAD~1)" | jq -e '. == ["first","third"]'
    git rm --quiet terraform/hosts/third.tf
    git -c user.name=test -c user.email=test@example.invalid commit -qm cleanup
    cp verified.json records.json.in
  )
  touch platform
  git add platform
  git -c user.name=test -c user.email=test@example.invalid commit -qm platform
  if bash deploy/changed-targets.sh "$base"; then exit 1; fi
  : > plans
  success=true GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2

  mkdir enroll/src
  cat > deploy/hosts.sh <<'SH'
#!/bin/bash
echo deployed
if [[ -n ${selected:-} ]]; then echo "$selected 127.0.0.1" > "$HOMELAB_WORKDIR/hosts.tsv"; fi
if [[ -n ${platform_vm:-} ]]; then
  mkdir -p "$HOMELAB_WORKDIR/nodes/first/platform"
  touch "$HOMELAB_WORKDIR/nodes/first/platform/guest-ssh-config"
fi
SH
  chmod +x deploy/hosts.sh
  export INSTALLER_OTP=otpauth://totp/Homelab?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  export RECOVERY_SSH_KEY=fake GITHUB_EVENT_NAME=push
  # Monitoring is off here. Operations access must still reach the Worker.
  export OPERATIONS_TOKEN=fixture-operations ALERT_TO=owner@example.invalid
  export RECOVERY_HASHES=$tmp/recovery.json
  jq 'map_values({generation, hash: "fixture-hash"})' hosts.json > "$RECOVERY_HASHES"
  if INSTALLER_OTP=123456 bash deploy/run.sh > rollout 2>&1; then exit 1; fi
  grep -F 'Expected a 32-character' rollout
  unlink enroll/node_modules/.bin/wrangler
  cat > enroll/node_modules/.bin/wrangler <<'SH'
#!/bin/bash
if [[ $1 == r2 ]]; then
  [[ -z ${r2_down:-} ]] || exit 1
  echo "$4" >> "$tmp/uploaded"
  cp "$6" "$tmp/uploaded.log"
  exit
fi
jq -e '.INSTALL_TOTP == "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" and (has("USB_TOKEN_SHA256") | not) and .OPERATIONS_TOKEN == "fixture-operations" and (has("ALERT_TO") | not)
       and ((.ROOT_HASHES | fromjson).first == {generation: 1, hash: "fixture-hash"})' "$5" >/dev/null
! grep -Fq fixture-hash "$3"
SH
  chmod +x enroll/node_modules/.bin/wrangler
  export PUSH_BASE=$(git rev-parse HEAD)
  echo 'locals { size = 28 }' > terraform/hosts/second.tf
  git -c user.name=test -c user.email=test@example.invalid commit -qam resize
  export GITHUB_SHA=$(git rev-parse HEAD)
  curl() {
    [[ $reply != offline ]] || return 7
    local out=/dev/stdout
    while (( $# )); do if [[ $1 == --output ]]; then out=$2; fi; shift; done
    printf '%s\n' "$reply" > "$out"
  }
  export -f curl
  check_worker() {
    reply=$1 bash deploy/run.sh > rollout
    grep -F "$2" rollout
    grep -Fx deployed rollout
  }
  current=$(jq -n --arg rev "$PUSH_BASE" '{worker_commit:$rev}')
  jq '.first.generation=3' "$RECOVERY_HASHES" > mismatched.json
  if RECOVERY_HASHES=$tmp/mismatched.json GITHUB_EVENT_NAME=workflow_dispatch bash deploy/run.sh > rollout 2>&1; then exit 1; fi
  grep -F 'Check recovery login generations' rollout
  check_worker "$current" "Keeping enrollment Worker"
  mkdir -p terraform/hosts
  echo 'locals { name = "delphi" }' > terraform/hosts/first.tf
  git add terraform/hosts/first.tf
  git -c user.name=test -c user.email=test@example.invalid commit -qm guest
  export PUSH_BASE=$GITHUB_SHA GITHUB_SHA=$(git rev-parse HEAD)
  check_worker "$current" "Keeping enrollment Worker"
  INSTALLER_OTP=${INSTALLER_OTP##*=} GITHUB_EVENT_NAME=workflow_dispatch check_worker "$current" "Publishing homelab-enroll"
  PUSH_BASE=$(printf '%040d' 0) check_worker "$current" "Publishing homelab-enroll"
  unrelated=$(git -c user.name=test -c user.email=test@example.invalid commit-tree HEAD^{tree} -m unrelated)
  for reply in offline '{}' '{"worker_commit":""}' "{\"worker_commit\":\"$base\"}" "{\"worker_commit\":\"$unrelated\"}"; do
    check_worker "$reply" "Publishing homelab-enroll"
  done

  # Every deployed host goes to the reader step. Platform credentials load
  # only with a running platform VM, or to refuse a missing backup VM later.
  unset GITHUB_OUTPUT LAB_PLATFORM LAB_VM_BACKUP LAB_DASHBOARDS
  handoff() {
    : > output
    reply=$current GITHUB_OUTPUT=$tmp/output bash deploy/run.sh > rollout
    rm -rf -- $(sed -n 's/^platform_work=//p' output)
    sed 's/=.*//' output | paste -sd ' '
  }
  test "$(handoff)" = ''
  export selected=first
  test "$(handoff)" = platform_work
  test "$(LAB_PLATFORM=true handoff)" = platform_work
  grep -F 'Registration waits for the next full Deploy' rollout
  test "$(LAB_PLATFORM=true platform_vm=1 handoff)" = 'platform_work platform'
  test "$(LAB_VM_BACKUP=true handoff)" = 'platform_work platform'
  unset selected

  # A successful deployment keeps its private log. A lost upload is only logged.
  export GITHUB_RUN_ID=77 GITHUB_RUN_ATTEMPT=1
  HOMELAB_REPORT_ERRORS=true check_worker "$current" "Keeping enrollment Worker"
  grep -Fx homelab-recovery/diagnostics/77-1/deploy.log uploaded
  grep -F 'Deploy exited 0' uploaded.log
  if grep -F fixture-operations uploaded.log; then exit 1; fi
  r2_down=1 HOMELAB_REPORT_ERRORS=true check_worker "$current" "Failed to save"

  # A rerun of an old push must not replace newer code. A new revert may.
  save() { git -c user.name=test -c user.email=test@example.invalid commit -qam "$1"; }
  old=$(git rev-parse HEAD)
  echo 'locals { size = 32 }' > terraform/hosts/second.tf
  save newer
  newer=$(git rev-parse HEAD)
  git checkout -q --detach "$old"
  for reply in "{\"worker_commit\":\"$newer\"}" \
      "{\"worker_commit\":\"$old\",\"hosts\":{\"first\":{\"verified_commit\":\"$old\"},\"second\":{\"verified_commit\":\"$newer\"}}}"; do
    for GITHUB_EVENT_NAME in push workflow_dispatch; do
      if reply=$reply GITHUB_SHA=$old GITHUB_RUN_ATTEMPT=2 bash deploy/run.sh > rollout; then exit 1; fi
      grep -F "Refusing to replace ${newer:0:12} with the older ${old:0:12}" rollout
      if grep -Fx deployed rollout; then exit 1; fi
    done
  done
  GITHUB_EVENT_NAME=push
  if reply=offline GITHUB_RUN_ATTEMPT=2 bash deploy/run.sh > rollout; then exit 1; fi
  grep -F 'Cannot confirm that this rerun is still current' rollout
  GITHUB_RUN_ATTEMPT=2 check_worker "{\"worker_commit\":\"$old\"}" "Publishing homelab-enroll"
  git checkout -q --detach "$newer"
  echo 'locals { size = 28 }' > terraform/hosts/second.tf
  save 'Revert newer'
  PUSH_BASE=$newer check_worker "{\"worker_commit\":\"$newer\"}" "Keeping enrollment Worker"
)
