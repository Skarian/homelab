#!/usr/bin/env bash
work=${HOMELAB_WORKDIR:?}
source tests/installer/qemu.sh
trial_api() { curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/$1" "${@:2}"; }
save_trial_errors() {
  # The trial Worker and its private history disappear at teardown. Never
  # query the production URL or print the response in the public job.
  [[ ${LIVE_TEST:-} == 1 && $TEST_HOST == "lab-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" &&
     $ENROLL_URL == "https://enroll-test-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.$DOMAIN" ]] || return 1
  local file=$work/trial-events.json
  trial_api diagnostics --max-time 20 |
    jq -e 'if (.events | type) == "array" then {events} else error("Invalid trial diagnostic history") end' \
      > "$file" || return 1
  if jq -e '.events | length > 0' "$file" >/dev/null; then evidence "$file"; fi
}
wait_for_guest() {
  local generation=$1 status deadline=$((SECONDS+3600))
  local endpoint="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/r2/buckets/homelab-recovery/objects"
  while true; do
    # Stop if this callback lost its parent, its generation or its Worker.
    trial_api hosts --max-time 20 --retry 2 |
      jq -e --arg host "$TEST_HOST" --argjson g "$generation" --arg run "$GITHUB_RUN_ID" '
        .hosts[$host] | .generation==$g and (.run|tostring)==$run' >/dev/null ||
      { echo 'Trial callback is no longer current or its parent was removed' >&2; return 1; }
    status=$(curl -sS --max-time 20 --retry 2 -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
      -o "$work/ready.json" -w '%{http_code}' "$endpoint/$TEST_HOST/ready-$generation.json") || return 1
    case "$status" in
      200) return 0 ;;
      404) (( SECONDS < deadline )) || { echo 'Timed out waiting for recovery' >&2; return 1; } ;;
      *) echo "Could not check trial readiness in R2 (HTTP $status)" >&2; return 1 ;;
    esac
    sleep 15
  done
}
# The Worker names a used generation. Every other refusal stays generic.
expect_old_nic_refused() {
  local code reason=$1
  code=$(curl -sS -o "$work/refusal" -w '%{http_code}' --data-binary "@$work/replay.json" "$ENROLL_URL/ready")
  [[ $code == 409 && $(<"$work/refusal") == "$reason" ]] ||
    { echo "Expected refusal 409 '$reason', got $code '$(head -c 200 "$work/refusal")'" >&2; return 1; }
}

# The callback is still waiting for ready-2.json. Reboot the empty QEMU
# replacement through its pinned loopback SSH connection before restoring data.
reboot_replacement() {
  local before identity deadline
  local lan=(timeout 30 ssh -n -F "$work/vm/ssh_config" -o HostName=127.0.0.1 -p 2221 pve1)
  [[ ${LIVE_TEST:-} == 1 && $TEST_HOST =~ ^lab-[0-9]+-[0-9]+$ &&
     $TEST_HOST == "lab-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT" ]] || return 1
  identity=$(trial_api hosts --max-time 20 | jq -cer --arg h "$TEST_HOST" '
    .hosts[$h] | select(.name==$h and .state=="joined" and .generation==2 and
      .macs==["52:54:00:12:34:52"] and .node_id and .address) | [.node_id,.address]') || return 1
  before=$("${lan[@]}" "set -e
    test \"\$(hostname -s)\" = '$TEST_HOST'
    case \$(systemd-detect-virt) in kvm|qemu) ;; *) exit 1 ;; esac
    until test ! -e /var/lib/homelab-enroll/authkey &&
      test \"\$(systemctl is-enabled homelab-enroll.service)\" = disabled; do sleep 1; done
    cat /proc/sys/kernel/random/boot_id") || return 1
  [[ $before =~ ^[a-f0-9-]{36}$ ]] || return 1
  progress "Rebooting the enrolled replacement with the installer still attached"
  # SSH can disconnect before returning the exit status. Never resend.
  "${lan[@]}" "grep -Fxq '$before' /proc/sys/kernel/random/boot_id &&
    systemctl reboot --no-block" || [[ $? == 255 ]] || return 1
  deadline=$((SECONDS+300))
  until "${lan[@]}" "set -e
    after=\$(cat /proc/sys/kernel/random/boot_id)
    test -n \"\$after\"
    test \"\$after\" != '$before' || { echo 'Boot ID has not changed' >&2; exit 1; }
    test ! -e /var/lib/homelab-enroll/authkey || { echo 'Enrollment key is still present' >&2; exit 1; }
    systemctl is-active --quiet tailscaled || { echo 'Tailscale service is inactive' >&2; exit 1; }
    tailscale status --json" 2>"$work/boot-probe.err" |
    jq -e --argjson want "$identity" '
      if .BackendState != "Running" then error("Tailscale backend is not running")
      elif .Self.ID != $want[0] then error("Tailscale device ID changed")
      elif (.TailscaleIPs | index($want[1])) == null then error("Tailscale address changed")
      else true end' >/dev/null 2>"$work/boot-status.err"; do
    (( SECONDS < deadline )) && kill -0 "$vm_pid" 2>/dev/null ||
      { echo 'Replacement did not recover its Tailscale identity after reboot' >&2
        cat "$work/boot-probe.err" "$work/boot-status.err" >&2; return 1; }
    sleep 5
  done
  progress "Replacement boot ID changed and the original Tailscale identity and address returned"
}

prepare_guest_network() {
  local generation=$1 dir=$work/vm key="homelab-recovery/$TEST_HOST/ready-$1.json"
  trial_api hosts | jq -er --arg host "$TEST_HOST" --argjson gen "$generation" '
    .hosts[$host] | select(.name==$host and .generation==$gen) |
    .host_keys | split("\n")[] | select(. != "") | "[127.0.0.1]:2221 " + .' > "$dir/pve_known_hosts"
  cat > "$dir/ssh_config" <<EOF
Host pve1
  HostName 127.0.0.1
  Port 2221
  User root
  IdentityFile $work/recovery
  UserKnownHostsFile $dir/pve_known_hosts
Host delphi
  HostName 192.0.2.11
  HostKeyAlias delphi
  User debian
  IdentityFile $dir/owner
  UserKnownHostsFile $dir/known_hosts
  ProxyJump pve1
Host *
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  BatchMode yes
  ConnectTimeout 15
  ServerAliveInterval 30
EOF
  if [[ $generation == 2 ]]; then reboot_replacement; fi
  ssh -F "$dir/ssh_config" pve1 bash -se -- "$TEST_HOST" < tests/backup/network.sh
  if [[ $generation == 2 ]]; then
    progress "Recovering Delphi from Drive before Terraform can touch the replacement"
    RCLONE_DRIVE_CONFIG=$drive_config bash tests/backup/run.sh drive live-recover "$dir"
  fi
  jq -n --arg host "$TEST_HOST" --argjson generation "$generation" --arg key "$(<"$dir/owner.pub")" \
    '{host:$host,generation:$generation,key:$key}' > "$dir/ready.json"
  echo "$key" >> "$work/test-exports"
  wrangler r2 object put "$key" --file "$dir/ready.json" --remote
}

boot_test_host() {
  local run failure stage='waiting for USB' previous='' saved='' vm=$work/boot-$1
  if [[ $1 == 1 ]]; then
    progress "Building generic installer with trial console output"
    prepare_test_installer
    "$work/build/build-iso.sh" "$work/test.iso" --fixture
  fi
  progress "Waiting for the Worker and opening enrollment"
  until curl -sS -o /dev/null "$ENROLL_URL/hosts"; do sleep 5; done
  test "$(curl -sS -o /dev/null -w '%{http_code}' "$ENROLL_URL/status")" = 401
  local password
  password=$(printf '%s' "$DEPLOY_TOKEN:status" | sha256sum | cut -d' ' -f1)
  if [[ $1 == 1 ]]; then trial_api open -X POST; fi
  progress "Enrollment open, starting QEMU as $(id -u):$(id -g)"
  mkdir "$vm"
  : > "$vm/serial"
  truncate -s 160G "$work/os-$1.raw"
  cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$work/vars.fd"
  sudo setfacl -m "u:$(id -u):rw" /dev/kvm
  getfacl -p /dev/kvm
  local usb_start=$SECONDS
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 3 -m 6G -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$work/vars.fd" -drive if=virtio,format=raw,file="$work/os-$1.raw" \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/test.iso" \
    -device usb-storage,drive=usb \
    -netdev user,id=net,hostfwd=tcp:127.0.0.1:2221-:22,hostfwd=tcp:127.0.0.1:18006-:8006 \
    -device virtio-net-pci,netdev=net,mac=52:54:00:12:34:5$1,romfile= \
    -serial file:"$vm/serial" -qmp unix:"$vm/qmp",server,nowait &
  vm_pid=$!
  echo "$vm_pid" > "$vm/pid"
  enter_address "boot-$1" "${ENROLL_URL#https://}" "${ENROLL_URL#https://}" 'Installer code'
  progress "Virtual USB boot to installer prompt took $((SECONDS-usb_start)) seconds"
  if [[ $1 == 2 ]]; then expect_old_nic_refused 'no eligible install'; fi
  enter_code "boot-$1"
  grep -aFx "iso-test:Host $TEST_HOST, generation $1" <(tr -d '\r' < "$vm/serial")
  grep -aF '/dev/vda (163840 MiB)' "$vm/serial"
  send_keys "boot-$1" erase Authorized
  while kill -0 "$vm_pid" 2>/dev/null; do
    trial_api hosts |
      jq --arg host "$TEST_HOST" --argjson g "$1" '.hosts[$host] | if .generation == $g then {state, phase, last_seen, retry, device_key_expiry, dispatch_failed, run: (.run // .deployment.run)} else null end' > "$work/enrollment.log"
    stage=$(jq -r '(.state // "waiting for USB") + (if .phase then " / " + .phase else "" end) +
      (if .retry then " (last failure: \(.retry.phase), exit \(.retry.code), attempt \(.retry.count) at \(.retry.at))"
       else "" end) + (if .last_seen then " | last contact " + .last_seen else "" end)' "$work/enrollment.log")
    if [[ $stage != "$previous" ]]; then
      progress "$TEST_HOST | $stage"
      previous=$stage
    fi
    failure=$(jq -r '.retry | select(.) | "\(.phase)-\(.code)"' "$work/enrollment.log")
    if [[ -n $failure && $failure != "$saved" ]]; then
      if jq -e '.retry.detail // "" | test("Could not get lock|Unable to acquire the dpkg frontend lock")' "$work/enrollment.log" >/dev/null; then
        log_event "Generation $1 installer reported a package manager lock"
      fi
      cp "$work/enrollment.log" "$work/gen-$1-$failure.json"
      if evidence "$work/gen-$1-$failure.json"; then saved=$failure; fi
    fi
    if jq -e '.retry.detail // "" | test("401 Unauthorized|does not have a Release file|is not signed")' "$work/enrollment.log" >/dev/null; then
      log_event "Package repository rejected the installer. See private enrollment diagnostics."
      return 1
    fi
    if run=$(jq -er '.run // empty' "$work/enrollment.log"); then
      jq -r '"Tailscale device key expiry at enrollment: \(.device_key_expiry)"' "$work/enrollment.log"
      progress "Following deployment https://github.com/$GITHUB_REPOSITORY/actions/runs/$run"
      prepare_guest_network "$1"
      gh run watch "$run" --exit-status --compact --interval 20
      local commit
      commit=$(gh run view "$run" --json headSha -q .headSha)
      curl -fsS -u "lab:$password" "$ENROLL_URL/status" | grep -F "Last verified ${commit:0:12}" >/dev/null
      trial_api hosts |
        jq -e --arg host "$TEST_HOST" --arg commit "$commit" '.hosts[$host].verified_commit == $commit'
      progress "Generation $1 virtual USB boot to verified VM deployment took $((SECONDS-usb_start)) seconds including interrupt and resume"
      return
    fi
    if jq -e '.dispatch_failed' "$work/enrollment.log" >/dev/null; then
      log_event "$TEST_HOST joined but GitHub rejected the deployment request"
      return 1
    fi
    sleep 10
  done
  local result=0
  wait "$vm_pid" || result=$?
  unset vm_pid
  progress "QEMU exited $result before enrollment · last stage $stage"
  return 1
}

replace_test_host() {
  local start=$SECONDS key="homelab-recovery/$TEST_HOST/verified.json"
  progress "Saving verified enrollment and discarding the first host"
  trial_api export > "$work/ledger.json"
  wrangler r2 object put "$key" --file "$work/ledger.json" --remote
  echo "$key" >> "$work/test-exports"
  kill "$vm_pid"
  wait "$vm_pid" || progress "QEMU exited $? after the requested stop"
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
  expect_old_nic_refused 'generation used'
  progress "Replay refused. Authorizing generation 2 on a blank disk with a new NIC"
  jq '.vars.HOSTS |= (fromjson | .[].generation=2 | .[].replace_generation=1 | tojson)' "$work/wrangler.json" > "$work/reinstall.json"
  trial_login 2
  jq --slurpfile login "$RECOVERY_HASHES" '.ROOT_HASHES=($login[0] | tojson)' "$work/secrets.json" > "$work/next.json"
  mv "$work/next.json" "$work/secrets.json"
  publish "$work/reinstall.json"
  boot_test_host 2
  expect_old_nic_refused 'no eligible install'
  trial_api hosts | jq -e --arg h "$TEST_HOST" '.hosts[$h]' > "$work/replacement.json"
  jq -e '.macs == ["52:54:00:12:34:52"] and .retired_macs == ["52:54:00:12:34:51"]' "$work/replacement.json"
  progress "Full recovery took $((SECONDS-start)) seconds. Verified the encrypted Delphi backup and Terraform adoption."

  progress "Checking local recovery SSH with Tailscale stopped on $TEST_HOST"
  jq -r '.host_keys | split("\n")[] |
    select(. != "") | "[127.0.0.1]:2221 " + .' "$work/replacement.json" > "$work/known_hosts"
  local lan=(ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -i "$work/recovery"
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$work/known_hosts" -p 2221 root@127.0.0.1)
  "${lan[@]}" 'systemctl is-active --quiet tailscaled && systemctl stop tailscaled'
  "${lan[@]}" 'test "$(systemctl is-active tailscaled)" = inactive && hostname -s' | grep -Fx "$TEST_HOST"
  local expected
  expected=$(jq -er --arg node "$TEST_HOST" '.[$node].hash' "$RECOVERY_HASHES" | sha256sum)
  [[ $("${lan[@]}" 'getent shadow root | cut -d: -f2 | sha256sum') == "$expected" ]]
  progress "Checking local Proxmox HTTPS with Tailscale stopped on $TEST_HOST"
  jq -er .ca "$work/replacement.json" > "$work/pve-ca.pem"
  curl -fsS --max-time 15 --noproxy '*' --cacert "$work/pve-ca.pem" \
    --connect-to "$TEST_HOST.$DOMAIN:8006:127.0.0.1:18006" "https://$TEST_HOST.$DOMAIN:8006/api2/json/access/domains" |
    jq -e 'any(.data[]; .realm == "pam")'
  "${lan[@]}" 'cat > /run/check-recovery.py' < tests/installer/recovery.py
  "${lan[@]}" "python3 /run/check-recovery.py $TEST_HOST.$DOMAIN" < "$work/root-2"
}

verify_test_guest() {
  export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$TEST_HOST
  export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$TEST_HOST.$DOMAIN:8006/
  source proxmox/api-token.sh
  progress "Checking private Proxmox access over Tailscale"
  curl -fsS --cacert "$PVE_CA_FILE" "${TF_VAR_pve_endpoint%/}/api2/json/access/domains" | jq -e 'any(.data[]; .realm == "pam")'
  if [[ $1 == 2 ]]; then
    progress "Destroying the adopted disposable VM on $TEST_HOST"
    (
      pve_token "$TEST_HOST"
      export SSL_CERT_FILE=$work/ca-bundle.pem
      terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
      terraform -chdir="$TF_DIR" state list > "$work/remaining"
      test ! -s "$work/remaining"
    )
    local url="$AWS_ENDPOINT_URL_S3/homelab-state/testing/$TEST_HOST/terraform.tfstate"
    curl -fsS --aws-sigv4 aws:amz:auto:s3 -u "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" -X DELETE "$url"
    [[ $(curl -sS --aws-sigv4 aws:amz:auto:s3 -u "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
      --head -o /dev/null -w '%{http_code}' "$url") == 404 ]]
    echo 'Verified an empty Terraform state and removal of the disposable backend key'
  fi
}
