#!/usr/bin/env bash
# Sourced only by run-lab.sh for an isolated GitHub-hosted trial.
work=${HOMELAB_WORKDIR:?}
trial_api() { curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/$1" "${@:2}"; }
boot_test_host() {
  local run failure stage='waiting for USB' previous='' saved=''
  local host=${2:-$TEST_HOST} generation=$1 nic=15 port=2221
  if [[ $host != "$TEST_HOST" ]]; then generation=1 nic=16 port=2222; fi
  if [[ $1 == 1 ]]; then
    progress "Building installer for $TEST_HOST at $ENROLL_URL"
    enroll/build-iso.sh "$work/test.iso" "$ENROLL_URL/answer"
  fi
  progress "Waiting for the Worker and opening enrollment"
  until curl -sS -o /dev/null "$ENROLL_URL/hosts"; do sleep 5; done
  test "$(curl -sS -o /dev/null -w '%{http_code}' "$ENROLL_URL/status")" = 401
  local password
  password=$(printf '%s' "$DEPLOY_TOKEN:status" | sha256sum | cut -d' ' -f1)
  if [[ $1 == 1 ]]; then trial_api open -X POST; fi
  progress "Enrollment open, starting QEMU as $(id -u):$(id -g)"
  truncate -s 64G "$work/os-$1.raw"
  cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$work/vars-$1.fd"
  # The runner can lose its KVM grant between the original and replacement boots.
  sudo setfacl -m "u:$(id -u):rw" /dev/kvm
  getfacl -p /dev/kvm
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 3 -m 5G -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$work/vars-$1.fd" -drive if=virtio,format=raw,file="$work/os-$1.raw" \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/test.iso" \
    -device usb-storage,drive=usb \
    -netdev user,id=net,hostfwd=tcp:127.0.0.1:$port-:22 -device virtio-net-pci,netdev=net,mac=52:54:00:12:34:$nic,romfile= &
  vm_pid=$!
  while kill -0 "$vm_pid" 2>/dev/null; do
    trial_api hosts |
      jq --arg host "$host" --argjson g "$generation" '.hosts[$host] | if .generation == $g then {state, phase, last_seen, retry, run} else null end' > "$work/enrollment.log"
    stage=$(jq -r '(.state // "waiting for USB") + (if .phase then " / " + .phase else "" end) +
      (if .retry then " (last failure: \(.retry.phase), exit \(.retry.code), attempt \(.retry.count) at \(.retry.at))"
       else "" end) + (if .last_seen then " | last contact " + .last_seen else "" end)' "$work/enrollment.log")
    if [[ $stage != "$previous" ]]; then
      progress "$host | $stage"
      previous=$stage
    fi
    # Preserve first evidence while the runner is still alive. Never print installer output.
    failure=$(jq -r '.retry | select(.) | "\(.phase)-\(.code)"' "$work/enrollment.log")
    if [[ -n $failure && $failure != "$saved" ]]; then
      cp "$work/enrollment.log" "$work/$failure.json"
      if evidence "$work/$failure.json"; then saved=$failure; fi
    fi
    if jq -e '.retry.detail // "" | test("401 Unauthorized|does not have a Release file|is not signed")' "$work/enrollment.log" >/dev/null; then
      log_event "Package repository rejected the installer. See private enrollment diagnostics."
      return 1
    fi
    if run=$(jq -er '.run // empty' "$work/enrollment.log"); then
      progress "Following deployment https://github.com/$GITHUB_REPOSITORY/actions/runs/$run"
      gh run watch "$run" --exit-status --compact --interval 20
      local commit
      commit=$(gh run view "$run" --json headSha -q .headSha)
      curl -fsS -u "lab:$password" "$ENROLL_URL/status" | grep -F "Last verified ${commit:0:12}" >/dev/null
      trial_api hosts |
        jq -e --arg host "$host" --arg commit "$commit" '.hosts[$host].verified_commit == $commit'
      return
    fi
    sleep 10
  done
  local result=0
  wait "$vm_pid" || result=$?
  unset vm_pid
  progress "QEMU exited $result before enrollment · last stage $stage"
  return 1
}

move_inventory() { jq --arg id "$TRIAL" 'with_entries(.key += ("-" + $id))'; }
move_test_host() {
  progress "Waiting for the move inventory on main with $TEST_HOST still running"
  until gh api "repos/$GITHUB_REPOSITORY/contents/trial-move.json?ref=main" -H 'Accept: application/vnd.github.raw+json' > "$work/move.json"; do sleep 30; done
  move_inventory < "$work/move.json" > "$HOSTS_FILE"
  jq --arg hosts "$(jq -c . "$HOSTS_FILE")" '.vars.HOSTS=$hosts' "$work/wrangler.json" > "$work/move-worker.json"
  publish "$work/move-worker.json"
  boot_test_host 2 "target-$TRIAL"
  progress "Move verified through app.$TEST_HOST.$DOMAIN"
}

replace_test_host() {
  local start=$SECONDS key="homelab-recovery/$TEST_HOST/verified.json"
  progress "Saving verified enrollment and discarding the first host"
  trial_api export > "$work/ledger.json"
  wrangler r2 object put "$key" --file "$work/ledger.json" --remote
  echo "$key" >> "$work/test-exports"
  kill "$vm_pid"
  wait "$vm_pid" || true
  unset vm_pid
  rm "$work/os-1.raw"
  trial_api import --data '{}'
  trial_api hosts | jq -e '.hosts == {} and .open == false'
  wrangler r2 object get "$key" --file "$work/restored.json" --remote
  cmp "$work/ledger.json" "$work/restored.json"
  trial_api import --data-binary "@$work/restored.json"
  trial_api hosts | jq -e --arg h "$TEST_HOST" '.open == false and .hosts[$h].state == "verified"'
  trial_api open -X POST
  jq --arg k "host:$TEST_HOST" '{network_interfaces:[{mac:.[$k].macs[0]}]}' "$work/restored.json" > "$work/replay.json"
  test "$(curl -sS -o "$work/refusal" -w '%{http_code}' -H "Authorization: Bearer $USB_TOKEN" --data-binary "@$work/replay.json" "$ENROLL_URL/answer")" = 409
  grep -F 'generation already served' "$work/refusal"
  progress "Replay refused. Authorizing generation 2 on a blank disk"
  jq '.vars.HOSTS |= (fromjson | .[].generation=2 | tojson)' "$work/wrangler.json" > "$work/reinstall.json"
  publish "$work/reinstall.json"
  boot_test_host 2
  progress "Full recovery took $((SECONDS-start)) seconds. Verified Drive record $TEST_HOST"

  progress "Checking local recovery SSH with Tailscale stopped on $TEST_HOST"
  trial_api hosts | jq -r --arg h "$TEST_HOST" '.hosts[$h].host_keys | split("\n")[] |
    select(. != "") | "[127.0.0.1]:2221 " + .' > "$work/known_hosts"
  local lan=(ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -i "$work/recovery"
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$work/known_hosts" -p 2221 root@127.0.0.1)
  "${lan[@]}" 'systemctl is-active --quiet tailscaled && systemctl stop tailscaled'
  "${lan[@]}" 'test "$(systemctl is-active tailscaled)" = inactive && hostname -s' | grep -Fx "$TEST_HOST"
}

verify_test_guest() {
  local work=$work owner=$TEST_HOST record=$TEST_HOST version
  if [[ $1 == move ]]; then
    owner=target-$TRIAL
    record=$TEST_HOST-unsaved
    ssh -F "$work/nodes/$TEST_HOST/guest-ssh-config" probe \
      'test "$(systemctl is-active homelab-probe)" = inactive && test "$(systemctl is-active homelab-backup.timer)" = inactive'
    work=$work/nodes/$owner
  fi
  export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_NODE=$owner
  export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$owner.$DOMAIN:8006/
  source scripts/pve-token.sh
  guest() { ssh -F "$work/guest-ssh-config" probe "$@"; }
  check() {
    ssh -F "$work/ssh_config" -o "HostName=app.$TEST_HOST.$DOMAIN" "$owner" \
      python3 - '"$(homelab-ip probe)"' "$1" "$record" "$2" < proxmox/tests/proxbase/check-app.py
  }
  destroy_guest() (
    if [[ $1 == move ]]; then
      work=$HOMELAB_WORKDIR/nodes/$2
      export TF_DATA_DIR=$work/terraform HOMELAB_SSH_CONFIG=$work/ssh_config TF_VAR_pve_endpoint=https://$2.$DOMAIN:8006/
    fi
    progress "Destroying the disposable guest on $2"
    pve_token "$2"
    SSL_CERT_FILE=$work/ca-bundle.pem terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
    curl -fsS --aws-sigv4 aws:amz:auto:s3 -u "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
      -X DELETE "$AWS_ENDPOINT_URL_S3/homelab-state/testing/$2/terraform.tfstate"
  )
  version=$(sed -n 's/^ *app_version: //p' apps/probe/app.yml)
  if [[ $1 == 1 ]]; then
    progress "Checking private Proxmox access over Tailscale"
    curl -fsS --cacert "$PVE_CA_FILE" "${TF_VAR_pve_endpoint%/}/api2/json/access/domains" | jq -e 'any(.data[]; .realm == "pam")'
    progress "Writing a record to $version"
    check "$version" write
    guest "echo $record > /var/lib/homelab-probe/files/marker"
    progress "Backing up the record to Google Drive"
    guest 'sudo systemctl stop homelab-backup.timer && sudo systemctl start homelab-backup.service'
    trial_api hosts | jq -e --arg h "$TEST_HOST" '.hosts[$h].backup.lastSuccess != null' ||
      { log_event "Missing backup report. Check the private guest journal in R2"; return 1; }
    progress "Overwriting the record and file after the last backup"
    record=$TEST_HOST-unsaved
    check "$version" write
    guest "echo $record > /var/lib/homelab-probe/files/marker && grep -Fx $record /var/lib/homelab-probe/files/marker"
    return
  fi
  progress "Reading the restored record from $version"
  check "$version" read
  guest "grep -Fx $record /var/lib/homelab-probe/files/marker"
  progress "Recovered the expected database and file from Drive for $owner"
  progress "Removing the test backup and guest"
  guest sudo rclone --config /etc/homelab-rclone.conf purge "gdrive:$TEST_HOST/probe"
  destroy_guest "$1" "$owner"
  if [[ $1 == move ]]; then destroy_guest "$1" "$TEST_HOST"; fi
  echo 'PASS: restored the Google Drive backup into a fresh guest'
}
