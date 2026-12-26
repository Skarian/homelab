#!/usr/bin/env bash
set -eu
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{deploy,guests,backups,config,enroll/node_modules/.bin}
cp config/validate-hosts.jq "$tmp/config/"
cp deploy/changed-targets.sh deploy/order-hosts.jq deploy/{hosts,progress,dns,wait-dns}.sh "$tmp/deploy/"
cp deploy/run.sh "$tmp/deploy/"
cp enroll/wrangler.jsonc "$tmp/enroll/"
cp guests/ssh.sh "$tmp/guests/"
cp backups/compose.sh "$tmp/backups/"
cd "$tmp"
unset DOMAIN LAB_MONITORING LAB_PLATFORM LAB_VM_BACKUP LAB_DASHBOARDS
echo lab.test > config/domain
jq -se -f config/validate-hosts.jq <<< '{"first":{"generation":2,"replace_generation":1}}'
jq -se -f config/validate-hosts.jq --args terraform/hosts/first.tf <<< '{"first":{"generation":1}}'
if jq -se -f config/validate-hosts.jq --args terraform/hosts/missing.tf <<< '{"first":{"generation":1}}'; then exit 1; fi
if jq -se -f config/validate-hosts.jq --args terraform/hosts/first.tf <<< '{"first":{"generation":1,"guests":{"vm":{}}}}'; then exit 1; fi
echo '{"first":{"generation":1,"guests":{"vm":{"app":"site"}}}}' > previous.json
if jq -se --slurpfile previous previous.json -f config/validate-hosts.jq --args terraform/hosts/first.tf <<< '{"first":{"generation":1}}'; then exit 1; fi
jq -se --slurpfile previous previous.json -f config/validate-hosts.jq --args terraform/hosts/other.tf <<< '{"other":{"generation":1}}'
for invalid in '{}' '{"generation":0}' '{"generation":1.5}' '{"generation":3,"replace_generation":1}' '{"generation":1,"guests":[]}'; do
  if jq -se -f config/validate-hosts.jq <<< "{\"first\":$invalid}"; then exit 1; fi
done
for guests in '{"api":{"app":"probe"}}' '{"probe":{"app":"web"}}' '{"probe":{"app":"probe","data_disk":{"datastore":"local","size_gb":1}}}'; do
  if jq -se -f config/validate-hosts.jq <<< "{\"first\":{\"generation\":1,\"guests\":$guests}}"; then exit 1; fi
done
export tmp HOMELAB_WORKDIR=$tmp GITHUB_STEP_SUMMARY=$tmp/summary ENROLL_URL=https://example.invalid DEPLOY_TOKEN=fake
export CLOUDFLARE_API_TOKEN=fake CLOUDFLARE_ZONE_ID=fake
git() { echo test-commit; }
terraform() { echo '{}'; }
sudo() { [[ $* == 'tee -a /etc/hosts' ]] && cat >> pinned; }
export RUNNER_ENVIRONMENT=github-hosted
getent() {
  if [[ $2 == app.* ]]; then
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
    *dns_records\?name.exact=app.*) echo "${existing:-null}" | jq '{success:true,result:[select(.) | {name:"app.probe.lab.test",type:"A"} + .]}' ;;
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
  if [[ $* == *"pvesh get /nodes/"* ]]; then
    if [[ $* == *"/nodes/second/"* ]]; then echo '[{"vmid":101,"status":"stopped"}]'
    else echo '[{"vmid":9101},{"vmid":9003,"template":1}]'; fi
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
if [[ -f $tmp/terraform/hosts/$HOMELAB_NODE.tf ]]; then
  cmp "$tmp/terraform/hosts/$HOMELAB_NODE.tf" "$TF_DIR/host.tf" || exit 1
  [[ -f $TF_DIR/.terraform.lock.hcl && -f $TF_DIR/backend.tf && ! -d $TF_DIR/hosts ]] || exit 1
  echo "$HOMELAB_NODE" >> "$tmp/native"
  echo "${WORKLOAD_ONLY:-full}" > "$tmp/scope"
  exit 0
fi
echo "$TF_CLI_ARGS_init $TF_VAR_guests" >> "$tmp/plans"
[[ ! -v RESTIC_PASSWORD && ! -v RCLONE_DRIVE_CONFIG ]] || exit 1
if [[ $(jq -r '.probe.app' <<< "$TF_VAR_guests") == probe ]]; then
  [[ $* == "-e @$HOMELAB_WORKDIR/backup.json" ]] || exit 1
  jq -e '
    .backup_password == "test-password" and .rclone_config == "test-drive" and
    .backup_url == (env.ENROLL_URL + "/backup/" + env.HOMELAB_NODE) and
    (.backup_token | length == 64) and .initialize_backup == false and
    .backup_repository == "rclone:gdrive:homelab/probe"
  ' "$HOMELAB_WORKDIR/backup.json" || exit 1
else
  [[ $# == 0 ]] || exit 1
fi
touch "$HOMELAB_WORKDIR/guests.tsv"
[[ $HOMELAB_NODE == second || ${success:-} == true ]]
EOF
export RESTIC_PASSWORD=test-password RCLONE_DRIVE_CONFIG=test-drive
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
echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":1,"guests":{"web":{"app":"web"}}}}' > hosts.json
for invalid in 'del(.first.canary_order)' '.first.canary_order=0' '.second.canary_order=1' '.first.canary_order="first"'; do
  jq "$invalid" hosts.json > invalid.json
  if HOSTS_FILE=$tmp/invalid.json bash deploy/hosts.sh; then exit 1; fi
done
if wrong=second bash deploy/hosts.sh 2>refusal; then exit 1; fi
grep -F 'Wrong host identity for second' refusal
if nopam=first bash deploy/hosts.sh; then exit 1; fi
echo '{"first":{"hash":"installed"},"second":{"hash":"changed"}}' > check-login.json
if RECOVERY_HASHES=$tmp/check-login.json bash deploy/hosts.sh 2>refusal; then exit 1; fi
grep -F 'Emergency login mismatch on second' refusal
test ! -s plans
(
  cp records.json.in saved.json
  jq '.second.backup={kind:"vm"}' saved.json > records.json.in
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
test ! -e nodes/first/backup.json
test ! -e nodes/second/backup.json
grep -Fx -- '-backend-config=key=production/first/terraform.tfstate {}' plans
test "$(wc -l < plans)" = 1
test ! -s verified
grep -F 'Skipping second after a failed deployment' summary
grep -F '"hosts":["first"]' events | grep 'first failed at'
grep -F 'first failed at' stage
: > plans
if lost=first success=true bash deploy/hosts.sh; then exit 1; fi
test "$(wc -l < plans)" = 1
test ! -s verified
: > plans
jq '.second.canary_order=1 | .first.canary_order=2' hosts.json > retry.json
(
  ansible-playbook() {
    [[ $* == "-i $HOMELAB_INVENTORY $tmp/proxmox/health/configure.yml" ]] || return 1
    [[ $(stat -c %a "$HOMELAB_WORKDIR/report.json") == 600 ]] || return 1
    local token
    token=$(printf 'fake:report:%s:1' "$HOMELAB_NODE" | sha256sum | cut -d' ' -f1)
    jq -e --arg t "$token" '.token == $t and .url == (env.ENROLL_URL + "/report/" + env.HOMELAB_NODE)' \
      "$HOMELAB_WORKDIR/report.json" || return 1
    echo "$HOMELAB_NODE" >> reported
  }
  export -f ansible-playbook
  LAB_MONITORING=true HOSTS_FILE=$tmp/retry.json success=true bash deploy/hosts.sh
  diff -u <(printf 'second\nfirst\n') reported
)
head -1 plans | grep -Fx -- '-backend-config=key=production/second/terraform.tfstate {"web":{"app":"web"}}'
test "$(wc -l < verified)" = 2
grep -q '/verified/second' verified
(
  mkdir -p terraform/hosts
  touch terraform/{backend.tf,.terraform.lock.hcl}
  echo 'locals { name = "delphi" }' > terraform/hosts/first.tf
  echo 'locals { name = "other" }' > terraform/hosts/second.tf
  jq '.first.guests = .second.guests | del(.second.guests)' hosts.json > mixed.json
  export HOMELAB_WORKDIR=$tmp/fresh GITHUB_STEP_SUMMARY=$tmp/fresh/summary
  mkdir "$HOMELAB_WORKDIR"
  if HOSTS_FILE=$tmp/mixed.json bash deploy/hosts.sh >conflict 2>&1; then exit 1; fi
  grep -F 'first has both Terraform and inventory guest declarations' conflict
  grep -F 'first failed at Checking guest declarations for first' "$HOMELAB_WORKDIR/stage"
  grep -F 'first at test-commit exited 1' "$GITHUB_STEP_SUMMARY"
  grep -F 'Skipping second after a failed deployment' "$GITHUB_STEP_SUMMARY"
  test ! -s native
  rm terraform/hosts/{first,second}.tf
)
echo '{"first":{"generation":1,"canary_order":1,"guests":{"probe":{"app":"probe"}}},"second":{"generation":1,"guests":{"probe":{"app":"probe"}}}}' > hosts.json
if bash deploy/hosts.sh; then exit 1; fi
test "$(wc -l < plans)" = 2
echo '{"second":{"generation":1,"guests":{"probe":{"app":"probe"}}},"first":{"generation":1,"canary_order":1,"guests":{"probe":{"app":"probe-stopped"}}}}' > hosts.json
reject_move() {
  jq "$1" hosts.json > move.json
  if HOSTS_FILE=$tmp/move.json bash deploy/hosts.sh 2> refusal; then exit 1; fi
  grep -F "$2" refusal
  test "$(wc -l < plans)" = 2
}
reject_move '.second.initialize_backup=true' 'A moved probe must restore its backup'
reject_move 'del(.first.canary_order) | .second.canary_order=1' 'The probe destination cannot run before its source'
reject_move '.first.generation=2' 'Both sides of a probe move must be enrolled'
reject_move '.second.generation=2' 'Both sides of a probe move must be enrolled'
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
  test "$(cut -f1 hosts.tsv | paste -sd ' ')" = 'third first second'
  test "$(wc -l < plans)" = 1
  grep -F 'production/third/' plans
  mv before plans
  mv original.json records.json.in
)
jq '.first.backup=true' records.json.in > previous.json
mv previous.json records.json.in
reject_move 'del(.first)' 'Declare the previous probe as probe-stopped'
jq 'del(.first.backup)' records.json.in > previous.json
mv previous.json records.json.in
if bash deploy/hosts.sh; then exit 1; fi
test "$(wc -l < plans)" = 3
tail -1 plans | grep probe-stopped
test ! -e nodes/first/backup.json
grep 'Skipping second' summary
if grep -F app.probe. dns; then exit 1; fi
export success=true
if existing='{"id":"manual"}' bash deploy/hosts.sh; then exit 1; fi
if grep -F app.probe. dns; then exit 1; fi
existing='{"id":"owned","comment":"app.probe.lab.test"}' bash deploy/hosts.sh > deploy.log
grep 'remaining cache 240s' deploy.log
grep -F 'dns_records/owned -X PUT' dns
grep -F app.probe. dns
test "$(wc -l < lookups)" = 3
if grep -F app.probe. pinned; then exit 1; fi
tail -1 verified | grep /verified/second

jq '{first:.second,second:.first}' hosts.json > rollback.json
: > plans
HOSTS_FILE=$tmp/rollback.json existing='{"id":"owned","comment":"app.probe.lab.test"}' bash deploy/hosts.sh
test "$(wc -l < plans)" = 2
head -1 plans | grep -F 'production/second/terraform.tfstate {"probe":{"app":"probe-stopped"}}'
tail -1 plans | grep -F 'production/first/terraform.tfstate {"probe":{"app":"probe"}}'

jq 'del(.second)' hosts.json > retire.json
: > plans
HOSTS_FILE=$tmp/retire.json bash deploy/hosts.sh
test "$(wc -l < plans)" = 1
grep -F 'production/first/terraform.tfstate {"probe":{"app":"probe-stopped"}}' plans

dig() { echo 'app.probe.lab.test. 59 IN A 127.0.0.2'; }
: > lookups
bash deploy/wait-dns.sh app.probe.lab.test 127.0.0.1 0

echo '{"second":{"generation":1,"alias":"delphi","guests":{"web":{"app":"web"}}}}' > hosts.json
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
test "$(tail -2 plans | sort -u)" = '-backend-config=key=production/second/terraform.tfstate {"web":{"app":"web"}}'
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
for bad in second 'bad.name' 'bad-' '' home backup enroll; do
  jq -n --arg a "$bad" '{second:{generation:1,alias:$a}}' > hosts.json
  if bash deploy/hosts.sh; then exit 1; fi
done
if jq -se -f config/validate-hosts.jq <<< '{"home":{"generation":1}}'; then exit 1; fi

(
  unset -f git
  git init -q
  mkdir -p config/services/web
  echo old > config/services/web/compose.yml
  git add config/services/web/compose.yml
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
  echo new > config/services/web/compose.yml
  git -c user.name=test -c user.email=test@example.invalid commit -qam update
  echo '{"first":{"generation":1,"canary_order":1,"guests":{"api":{"app":"api"}}},"second":{"generation":1,"guests":{"site":{"app":"web"}}}}' > hosts.json
  bash deploy/changed-targets.sh "$base" | jq -e '. == {services:["web"], hosts:[]}'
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
    jq '.third=.second | .third.name="third"' verified.json > records.json.in
    jq '.third=.second' hosts.json > subset.json
    export HOSTS_FILE=$tmp/subset.json GITHUB_EVENT_NAME=push
    : > plans
    if bash deploy/hosts.sh 2>refusal; then exit 1; fi
    grep -F 'No named canary' refusal
    test ! -s plans
    jq '.third.canary_order=2' subset.json > alternate.json
    HOSTS_FILE=$tmp/alternate.json bash deploy/hosts.sh
    head -1 plans | grep -F 'production/third/'
    tail -1 plans | grep -F 'production/second/'
    test "$(wc -l < plans)" = 2
  )
  jq '.first.deployment.stage="Failed"' verified.json > records.json.in
  : > plans
  GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2
  jq '.second.state="joined"' verified.json > records.json.in
  : > plans
  LAB_PLATFORM=true GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2
  test ! -s scoped
  cp verified.json records.json.in
  : > plans
  GITHUB_EVENT_NAME=workflow_dispatch bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2
  jq '.first.guests.api.app="probe-stopped"' hosts.json > invalid-role.json
  : > plans
  if HOSTS_FILE=$tmp/invalid-role.json GITHUB_EVENT_NAME=push bash deploy/hosts.sh 2> refusal; then exit 1; fi
  grep -F 'Reserve the probe guest' refusal
  test ! -s plans
  (
    previous=$(git rev-parse HEAD)
    jq --arg rev "$previous" 'map_values(.verified_commit = $rev | .deployment.commit = $rev)' verified.json > records.json.in
    echo '{"first":{"generation":1,"canary_order":1},"second":{"generation":1}}' > hosts.json
    echo 'locals { name = "delphi" }' > terraform/hosts/first.tf
    git add terraform/hosts/first.tf
    git -c user.name=test -c user.email=test@example.invalid commit -qm delphi
    bash deploy/changed-targets.sh "$previous" | jq -e '. == {services:[], hosts:["first"]}'
    bash deploy/changed-targets.sh "$base" | jq -e '. == {services:["web"], hosts:["first"]}'
    : > plans
    : > native
    GITHUB_EVENT_NAME=push bash deploy/hosts.sh
    test "$(cat native)" = first
    test "$(cat scope)" = 1
    test ! -s plans
    git mv terraform/hosts/{first,second}.tf
    git -c user.name=test -c user.email=test@example.invalid commit -qm rename
    bash deploy/changed-targets.sh "$(git rev-parse HEAD~1)" | jq -e '.hosts == ["first","second"]'
    git rm --quiet terraform/hosts/second.tf
    git -c user.name=test -c user.email=test@example.invalid commit -qm cleanup
    cp verified.json records.json.in
  )
  touch platform
  git add platform
  git -c user.name=test -c user.email=test@example.invalid commit -qm platform
  if bash deploy/changed-targets.sh "$base"; then exit 1; fi
  : > plans
  GITHUB_EVENT_NAME=push bash deploy/hosts.sh
  test "$(wc -l < plans)" = 2

  mkdir enroll/src
  printf '#!/bin/bash\necho deployed\n' > deploy/hosts.sh
  chmod +x deploy/hosts.sh
  export INSTALLER_OTP=otpauth://totp/Homelab?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
  export RECOVERY_SSH_KEY=fake GITHUB_EVENT_NAME=push
  export RECOVERY_HASHES=$tmp/recovery.json
  jq 'map_values({generation, hash: "fixture-hash"})' hosts.json > "$RECOVERY_HASHES"
  if INSTALLER_OTP=123456 bash deploy/run.sh > rollout 2>&1; then exit 1; fi
  grep -F 'Expected a 32-character' rollout
  unlink enroll/node_modules/.bin/wrangler
  cat > enroll/node_modules/.bin/wrangler <<'SH'
#!/bin/bash
jq -e '.INSTALL_TOTP == "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" and (has("USB_TOKEN_SHA256") | not)
       and ((.ROOT_HASHES | fromjson).first == {generation: 1, hash: "fixture-hash"})' "$5" >/dev/null
! grep -Fq fixture-hash "$3"
SH
  chmod +x enroll/node_modules/.bin/wrangler
  export PUSH_BASE=$(git rev-parse HEAD)
  echo newer > config/services/web/compose.yml
  git -c user.name=test -c user.email=test@example.invalid commit -qam service
  export GITHUB_SHA=$(git rev-parse HEAD)
  curl() {
    [[ $reply != offline ]] || return 7
    printf '%s\n' "$reply"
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
)

mkdir -p config/services/web
touch config/services/web/compose.yml
echo '{"first":{"generation":1,"guests":{"web":{"app":"web"}}},"second":{"generation":2,"guests":{"web":{"app":"web"}}}}' > hosts.json
curl() { jq '{hosts:map_values(. + {address:"127.0.0.1",host_keys:"key",verified_commit:"ok"})}' hosts.json; }
restic() { [[ $* == 'cat config' ]]; }
export -f restic
export PATH="$tmp:$PATH" DOMAIN=example.invalid RCLONE_DRIVE_CONFIG=fake
unset -f ssh
cat > ssh <<'EOF'
#!/bin/bash
case "$*" in
  *"first homelab-ip"*) echo "web 100 127.0.0.1" ;;
  *"second homelab-ip web --with-id") echo "web 101 127.0.0.1" ;;
  *--pass-stdin*) cat >/dev/null; echo '{"exitcode":0}' ;;
  *"guest exec 100"*)
    if [[ ! -e agent-down ]]; then touch agent-down; echo 'QEMU guest agent is not running' >&2; exit 1; fi
    echo '{"exitcode":0,"out-data":"key"}' ;;
  *"guest exec 101"*)
    if [[ ! -e booting ]]; then touch booting; echo '{"exitcode":1}'; exit 0; fi
    echo '{"exitcode":0,"out-data":"key"}' ;;
  *) exit 1 ;;
esac
EOF
chmod +x ssh
echo 'echo "$HOMELAB_NODE $*" >> backed-up' > backups/compose-data.sh
if bash backups/compose.sh >backup.log 2>&1; then exit 1; fi
grep -Fx 'QEMU guest agent is not running' backup.log
grep -Fx 'Backup failed for first.web' backup.log
grep -Fx 'second backup web' backed-up
mkdir samples
mv config/services/web samples/
mkdir config/services/native
touch config/services/native/app.yml
echo '{"second":{"generation":2,"guests":{"web":{"app":"web"},"native":{"app":"native"},"probe":{"app":"probe-stopped"}}}}' > hosts.json
: > backed-up
if bash backups/compose.sh >backup.log 2>&1; then exit 1; fi
grep -Fx 'Backup failed for second.web' backup.log
test ! -s backed-up
echo '{"second":{"generation":2,"guests":{"web":{"app":"web"}}}}' > hosts.json
HOMELAB_SERVICES="$tmp/samples" bash backups/compose.sh
grep -Fx 'second backup web' backed-up
