#!/usr/bin/env bash
# Two independent, disposable Proxbase installations. No production checkout,
# enrollment, tailnet, VM credentials, DNS zone or object store in the test.
set -euo pipefail
umask 077
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true ]]
repo=$PWD
fixture=$repo/tests/rollout
fleet=$(mktemp -d)
export fleet round TF_VAR_owner_key
cleanup() {
  for host in pve1 spare1; do
    if [[ -S $fleet/$host.sock ]]; then
      command ssh -F "$fleet/$host.ssh" -S "$fleet/$host.sock" -O exit "$host" || :
    fi
  done
  rm -rf -- "$fleet"
}
trap cleanup EXIT

# Each node has its own SSH identity and PVE CA. Forward to distinct loopback
# addresses so the actual hostname, certificate, API and SSH checks all run.
pve() {
  local host=$1
  shift
  command ssh -F "$fleet/$host.ssh" "$host" "$@"
}
connect() {
  local cluster=$1 host=$2 address=$3 envfile=$fleet/$1.env
  proxbase ssh "$cluster" "$host" -- true
  proxbase env "$cluster" --format json > "$envfile"
  jq -er --arg host "$host" '"Host \($host)\n  HostName 127.0.0.1\n  User root\n  Port \(.nodes[0].sshPort)\n  IdentityFile \(.sshKey)"' \
    "$envfile" > "$fleet/$host.ssh"
  cat >> "$fleet/$host.ssh" <<EOF
  IdentitiesOnly yes
  BatchMode yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ${XDG_DATA_HOME:-$HOME/.local/share}/proxbase/clusters/$cluster/run/known_hosts
EOF
  jq -er '"  Port 2222\n  IdentitiesOnly yes\n  IdentityFile \(.sshKey)"' "$envfile" > "$fleet/$host.options"
  command ssh -F "$fleet/$host.ssh" -fNM -S "$fleet/$host.sock" -o ExitOnForwardFailure=yes \
    -L "$address:2222:127.0.0.1:22" -L "$address:8006:127.0.0.1:8006" "$host"
  pve "$host" bash -se -- "$host" < "$repo/tests/backup/network.sh"
  pve "$host" cat /etc/ssh/ssh_host_ed25519_key.pub > "$fleet/$host.pub"
  jq -n --arg name "$host" --arg address "$address" --rawfile host_keys "$fleet/$host.pub" \
    --rawfile ca "$(jq -er .caCert "$envfile")" \
    '{name:$name,address:$address,host_keys:$host_keys,ca:$ca,generation:1,state:"joined"}' > "$fleet/$host.json"
  echo "$address $host.$DOMAIN" | sudo tee -a /etc/hosts >/dev/null
}

# shellcheck source=tests/rollout/providers.sh
source "$fixture/providers.sh"
connect trial pve1 127.0.0.2
connect target spare1 127.0.0.3
ssh-keygen -q -t ed25519 -N '' -f "$fleet/owner"
TF_VAR_owner_key=$(cat "$fleet/owner.pub")

# Use real commits for changed-targets.sh. Only generated guest declarations
# are tracked in this temporary repository, with no remote.
mkdir -p "$fleet/repo"/{config,terraform/hosts,enroll/node_modules/.bin}
git archive HEAD deploy proxmox images config/validate-hosts.jq \
  terraform/{main.tf,provider.tf,versions.tf,.terraform.lock.hcl} | tar -x -C "$fleet/repo"
cd "$fleet/repo"
install -m 700 "$fixture/save.sh" enroll/node_modules/.bin/wrangler
printf 'terraform {\n  backend "local" {}\n}\n' > terraform/backend.tf
echo '{"pve1":{"generation":1},"spare1":{"generation":1}}' > hosts.json
git init -q
revision() {
  git add terraform/checkpoint.tf terraform/hosts
  git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm "$1"
}
declarations() {
  for host in pve1 spare1; do
    sed "s/\\[\"guest-delphi\", \"terraform\"\\]/sort([\"guest-delphi\", \"terraform\", \"$host-$1\", local.checkpoint])/" \
      "$repo/tests/live/delphi.tf" > "terraform/hosts/$host.tf"
  done
}
run() {
  local status=0
  round=$fleet/$1
  mkdir "$round"
  : > "$round/events"
  echo "::group::Rollout $1"
  HOMELAB_WORKDIR=$round GITHUB_STEP_SUMMARY=$round/summary pause=${2:-} \
    bash deploy/hosts.sh 2>&1 | tee "$round/log" || status=$?
  echo "::endgroup::"
  cat "$round/events"
  if grep -F 'Worker status update failed' "$round/log"; then exit 1; fi
  if [[ -n ${2:-} ]]; then
    (( status != 0 )) || { echo "Rollout unexpectedly succeeded with VM 302 paused on $2" >&2; exit 1; }
    grep -Fx "paused $2" "$round/events" || { echo "Fixture did not pause VM 302 on $2" >&2; exit 1; }
    grep -F 'VM 302 expected running, got status running and QMP paused' "$round/log" ||
      { echo "Rollout exited $status without identifying the paused VM 302 on $2" >&2; exit 1; }
  else
    (( status == 0 )) || { echo "Rollout $1 failed with exit $status" >&2; exit "$status"; }
    for host in pve1 spare1; do
      jq -e --arg sha "$(git rev-parse HEAD)" '.verified_commit == $sha' "$fleet/$host.json"
    done
  fi
  for host in pve1 spare1; do
    pve "$host" pveum user token list terraform@pve --output-format json | jq -e 'length == 0'
  done
}
plan() {
  jq -e --arg action "$2" --arg node "$1" '
    [.resource_changes[] | select(.type == "proxmox_virtual_environment_vm") |
     [.change.after.node_name, .change.after.vm_id, .change.actions]] == [[$node,302,[$action]]]' \
    "$round/nodes/$1/plan.json"
}
identity() {
  pve "$1" qm guest exec 302 -- cat /proc/sys/kernel/random/boot_id /etc/machine-id |
    jq -er 'select(.exitcode == 0) | .["out-data"] | select(length > 64)'
}
check_guest() {
  local host=$1
  identity "$host" | cmp "$fleet/$host.identity" -
  pve "$host" pvesh get "/nodes/$host/qemu/302/config" --output-format json |
    jq -e --arg stage "$2" --arg tag "$host-$3" '
      (.tags | split(";")) as $tags | ($tags | index($stage)) != null and ($tags | index($tag)) != null'
}

echo 'locals { checkpoint = "baseline" }' > terraform/checkpoint.tf
declarations initial
revision baseline
run baseline
grep -F 'Rollout order: pve1 spare1' "$round/summary"
for host in pve1 spare1; do
  plan "$host" create
  identity "$host" > "$fleet/$host.identity"
  check_guest "$host" baseline initial
done
if cmp -s "$fleet/pve1.identity" "$fleet/spare1.identity"; then exit 1; fi

# Change the live ranking without touching inventory. Both hosts have 302.
pve pve1 qm create 303 --name busy --memory 128 --cores 1 --onboot 0
pve pve1 qm start 303
pve pve1 qm config 302 > "$fleet/before"
cp "$fleet/production/pve1/terraform.tfstate" "$fleet/before.tfstate"
baseline=$(git rev-parse HEAD)
echo 'locals { checkpoint = "shared" }' > terraform/checkpoint.tf
revision shared
run failed spare1
grep -F 'Rollout order: spare1 pve1' "$round/summary"
grep -F 'Skipping pve1 after a failed deployment' "$round/summary"
diff -u <(printf '%s\n' 'started spare1' 'exported spare1' 'paused spare1') "$round/events"
plan spare1 update
test ! -f "$round/nodes/pve1/plan.json"
cmp "$fleet/before.tfstate" "$fleet/production/pve1/terraform.tfstate"
pve pve1 qm config 302 | cmp "$fleet/before" -
check_guest pve1 baseline initial
jq -es --arg sha "$baseline" 'all(.[]; .verified_commit == $sha)' "$fleet"/{pve1,spare1}.json
jq -e --arg sha "$(git rev-parse HEAD)" '.deployment.commit == $sha and (.deployment.stage | startswith("spare1 failed"))' \
  "$fleet/spare1.json"
echo 'Live ranking picked the less busy host. A paused guest blocked verification and the other host was untouched.'

pve spare1 qm resume 302
check_guest spare1 shared initial
run retry
diff -u <(printf '%s\n' 'started spare1' 'exported spare1' 'verified spare1' \
  'started pve1' 'exported pve1' 'verified pve1') "$round/events"
plan spare1 no-op
plan pve1 update
for host in pve1 spare1; do check_guest "$host" shared initial; done
echo 'The same commit verified the no-op canary before updating its peer.'

declarations independent
for host in pve1 spare1; do cat "$fixture/overlap.tf" >> "terraform/hosts/$host.tf"; done
revision independent
run parallel
grep -F 'Applying independent VM changes concurrently' "$round/summary"
for host in pve1 spare1; do
  test -f "$round/applying-$host"
  plan "$host" update
  check_guest "$host" shared independent
done
echo 'Both independent Terraform applies overlapped. Both guests kept their boot and machine IDs.'
