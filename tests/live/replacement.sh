#!/usr/bin/env bash
work=${HOMELAB_WORKDIR:?}
source tests/installer/qemu.sh
trial_api() { curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/$1" "${@:2}"; }
expect_old_nic_refused() {
  local code
  code=$(curl -sS -o "$work/refusal" -w '%{http_code}' --data-binary "@$work/replay.json" "$ENROLL_URL/ready")
  test "$code" = 409
  grep -Fx 'no eligible install' "$work/refusal"
}
boot_test_host() {
  local run failure stage='waiting for USB' previous='' saved='' vm=$work/boot-$1
  if [[ $1 == 1 ]]; then
    progress "Building installer for $TEST_HOST at $ENROLL_URL"
    prepare_test_installer
    "$work/build/build-iso.sh" "$work/test.iso" "$ENROLL_URL/answer"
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
  console_wait "$vm" 'Installer code'
  if [[ $1 == 2 ]]; then expect_old_nic_refused; fi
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
      gh run watch "$run" --exit-status --compact --interval 20
      local commit
      commit=$(gh run view "$run" --json headSha -q .headSha)
      curl -fsS -u "lab:$password" "$ENROLL_URL/status" | grep -F "Last verified ${commit:0:12}" >/dev/null
      trial_api hosts |
        jq -e --arg host "$TEST_HOST" --arg commit "$commit" '.hosts[$host].verified_commit == $commit'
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
  expect_old_nic_refused
  progress "Replay refused. Authorizing generation 2 on a blank disk with a new NIC"
  jq '.vars.HOSTS |= (fromjson | .[].generation=2 | .[].replace_generation=1 | tojson)' "$work/wrangler.json" > "$work/reinstall.json"
  trial_login 2
  jq --slurpfile login "$RECOVERY_HASHES" '.ROOT_HASHES=($login[0] | tojson)' "$work/secrets.json" > "$work/next.json"
  mv "$work/next.json" "$work/secrets.json"
  publish "$work/reinstall.json"
  boot_test_host 2
  expect_old_nic_refused
  trial_api hosts | jq -e --arg h "$TEST_HOST" '.hosts[$h]' > "$work/replacement.json"
  jq -e '.macs == ["52:54:00:12:34:52"] and .retired_macs == ["52:54:00:12:34:51"]' "$work/replacement.json"
  progress "Full recovery took $((SECONDS-start)) seconds. Verified Drive record $TEST_HOST"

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
  guest() { ssh -F "$work/guest-ssh-config" probe "$@"; }
  web() { ssh -F "$work/guest-ssh-config" web "$@"; }
  local record=$TEST_HOST version
  check() {
    ssh -F "$work/ssh_config" -o "HostName=app.$TEST_HOST.$DOMAIN" "$TEST_HOST" \
      python3 - '"$(homelab-ip probe)"' "$1" "$record" "$2" < tests/check-probe.py
  }
  destroy_guest() (
    progress "Destroying the disposable guest on $TEST_HOST"
    pve_token "$TEST_HOST"
    SSL_CERT_FILE=$work/ca-bundle.pem terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
  )
  version=$(sed -n 's/^ *app_version: //p' "$HOMELAB_SERVICES/probe/app.yml")
  if [[ $1 == 1 ]]; then
    progress "Backing up the running Compose stack to the trial Drive repository"
    web "sudo docker-compose -f /opt/homelab/compose.yml exec -T web sh -c 'echo $record > /www/index.html'"
    bash backups/compose.sh initialize
    bash backups/compose.sh backup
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
  progress "Recovered the last Drive snapshot. Lost exactly one later database update and one file edit"
  progress "Restoring Compose files from Drive on the replacement host"
  export RCLONE_CONFIG=$work/rclone.conf RESTIC_REPOSITORY=rclone:gdrive:$TEST_HOST/compose
  printf '%s\n' "$RCLONE_DRIVE_CONFIG" > "$RCLONE_CONFIG"
  bash backups/compose-data.sh restore web
  printf '[app]\nweb\n' > "$work/web.ini"
  ANSIBLE_CONFIG=$PWD/proxmox/ansible.cfg ANSIBLE_SSH_ARGS="-F $work/guest-ssh-config" \
    ansible-playbook -i "$work/web.ini" guests/compose.yml -e stack=web
  web "sudo docker-compose -f /opt/homelab/compose.yml exec -T web wget -qO- http://127.0.0.1:8080/" | grep -Fx "$record"
  rclone purge "gdrive:$TEST_HOST/compose"
  progress "Removing the test backup and guest"
  guest sudo rclone --config /etc/homelab-rclone.conf purge "gdrive:$TEST_HOST/probe"
  destroy_guest
  curl -fsS --aws-sigv4 aws:amz:auto:s3 -u "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
    -X DELETE "$AWS_ENDPOINT_URL_S3/homelab-state/testing/$TEST_HOST/terraform.tfstate"
  echo 'PASS: restored the Google Drive backup into a fresh guest'
}
