#!/usr/bin/env bash
# Sourced only by run-lab.sh for an isolated GitHub-hosted trial.
work=${HOMELAB_WORKDIR:?}
trial_api() { curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/$1" "${@:2}"; }
boot_test_host() {
  local run failure stage='waiting for USB' previous='' saved=''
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
  cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$work/vars.fd"
  # The runner can lose its KVM grant between the original and replacement boots.
  sudo setfacl -m "u:$(id -u):rw" /dev/kvm
  getfacl -p /dev/kvm
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 3 -m 5G -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$work/vars.fd" -drive if=virtio,format=raw,file="$work/os-$1.raw" \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/test.iso" \
    -device usb-storage,drive=usb \
    -netdev user,id=net -device virtio-net-pci,netdev=net,romfile= &
  vm_pid=$!
  while kill -0 "$vm_pid" 2>/dev/null; do
    trial_api hosts |
      jq --arg host "$TEST_HOST" --argjson g "$1" '.hosts[$host] | if .generation == $g then {state, phase, last_seen, retry, run} else null end' > "$work/enrollment.log"
    stage=$(jq -r '(.state // "waiting for USB") + (if .phase then " / " + .phase else "" end) +
      (if .retry then " (last failure: \(.retry.phase), exit \(.retry.code), attempt \(.retry.count) at \(.retry.at))"
       else "" end) + (if .last_seen then " | last contact " + .last_seen else "" end)' "$work/enrollment.log")
    if [[ $stage != "$previous" ]]; then
      progress "$TEST_HOST | $stage"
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
        jq -e --arg host "$TEST_HOST" --arg commit "$commit" '.hosts[$host].verified_commit == $commit'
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
}

verify_routes() (
  progress "Checking private Proxmox access over Tailscale"
  local path=/api2/json/access/domains origin tunnel url code
  curl -fsS --cacert "$PVE_CA_FILE" "${TF_VAR_pve_endpoint%/}$path" | jq -e 'any(.data[]; .realm == "pam")'

  progress "Serving a disposable public marker through Cloudflare Tunnel"
  origin=$(docker run -d --rm busybox@sha256:5b0da975d434fb4475a57a353c505122dffbe8b066b7414a3a4391e20bc41028 \
    sh -c 'mkdir /www && echo "$1" > /www/index.html && exec httpd -f -p 8080 -h /www' sh "$TEST_HOST")
  trap 'docker rm -f ${tunnel:-} "$origin" >/dev/null' EXIT
  tunnel=$(docker run -d --network "container:$origin" \
    cloudflare/cloudflared@sha256:cfe98613e211b393c5dd7dfd7adc4d302a16d87d7601b5f193edf343cc1e0254 \
    tunnel --no-autoupdate --url http://127.0.0.1:8080)
  until url=$(docker logs "$tunnel" 2>&1 | grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' | grep -v '^https://api\.'); do
    if [[ $(docker inspect -f '{{.State.Running}}' "$tunnel") != true ]]; then docker logs "$tunnel"; exit 1; fi
    sleep 1
  done
  # The guest has internet access but no Tailscale client.
  guest "curl -fsS --retry 6 --retry-all-errors '$url/'" | grep -Fx "$TEST_HOST"
  code=$(guest "curl -sS -o /dev/null -w '%{http_code}' '$url$path'")
  progress "Public marker verified and Proxmox path returned $code"
  test "$code" = 404
)

verify_test_guest() {
  export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$TEST_HOST
  export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$TEST_HOST.$DOMAIN:8006/
  source scripts/pve-token.sh
  guest() { ssh -F "$work/guest-ssh-config" probe "$@"; }
  local record=$TEST_HOST version
  check() {
    ssh -F "$work/ssh_config" -o "HostName=app.$TEST_HOST.$DOMAIN" "$TEST_HOST" \
      python3 - probe.internal "$1" "$record" "$2" < proxmox/tests/proxbase/check-app.py
  }
  destroy_guest() (
    progress "Destroying the disposable guest on $TEST_HOST"
    pve_token "$TEST_HOST"
    SSL_CERT_FILE=$work/ca-bundle.pem terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
  )
  version=$(sed -n 's/^ *app_version: //p' apps/probe/app.yml)
  if [[ $1 == 1 ]]; then
    verify_routes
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
  progress "Removing the test backup and guest"
  guest sudo rclone --config /etc/homelab-rclone.conf purge "gdrive:$TEST_HOST/probe"
  destroy_guest
  curl -fsS --aws-sigv4 aws:amz:auto:s3 -u "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
    -X DELETE "$AWS_ENDPOINT_URL_S3/homelab-state/testing/$TEST_HOST/terraform.tfstate"
  echo 'PASS: restored the Google Drive backup into a fresh guest'
}
