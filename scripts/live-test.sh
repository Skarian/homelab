#!/usr/bin/env bash
# Sourced only by run-lab.sh for an isolated GitHub-hosted trial.
work=${HOMELAB_WORKDIR:?}
boot_test_host() {
  local run failure stage='waiting for USB' previous='' saved=''
  progress "Building installer for $TEST_HOST at $ENROLL_URL"
  enroll/build-iso.sh "$work/test.iso" "$ENROLL_URL/answer"
  progress "Waiting for the Worker and opening enrollment"
  until curl -sS -o /dev/null "$ENROLL_URL/hosts"; do sleep 5; done
  curl -fsS -o /dev/null -X POST -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/open"
  progress "Enrollment open, starting QEMU as $(id -u):$(id -g)"
  truncate -s 64G "$work/os.raw"
  cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$work/vars.fd"
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 3 -m 5G -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$work/vars.fd" -drive if=virtio,format=raw,file="$work/os.raw" \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/test.iso" \
    -device usb-storage,drive=usb \
    -netdev user,id=net -device virtio-net-pci,netdev=net,romfile= &
  vm_pid=$!
  while kill -0 "$vm_pid" 2>/dev/null; do
    curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/hosts" |
      jq --arg host "$TEST_HOST" '.hosts[$host] | {state, phase, last_seen, retry, run}' > "$work/enrollment.log"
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
      if [[ -n ${WAIT_FOR_MERGE:-} ]]; then
        progress "Ready for a merge targeting $TEST_HOST"
        local since
        since=$(gh run view "$run" --json createdAt -q .createdAt)
        until run=$(gh run list -w deploy.yml -b main -e push --created ">=$since" --json databaseId -q '.[0].databaseId') && [[ -n $run ]]; do sleep 10; done
        progress "Checking merged deployment https://github.com/$GITHUB_REPOSITORY/actions/runs/$run"
        gh run watch "$run" --exit-status --compact --interval 20
      fi
      local commit
      commit=$(gh run view "$run" --json headSha -q .headSha)
      curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/hosts" |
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

verify_test_guest() {
  export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$TEST_HOST
  export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$TEST_HOST.$DOMAIN:8006/
  source scripts/pve-token.sh
  guest() { ssh -F "$work/guest-ssh-config" probe "$@"; }
  # Recompute on the merge runner to detect a guest reboot or replacement.
  local record
  record=$(guest cat /proc/sys/kernel/random/boot_id)
  check() { guest python3 - 127.0.0.1 "$1" "$record" "$2" < proxmox/tests/proxbase/check-app.py; }
  destroy_guest() (
    progress "Destroying the disposable guest on $TEST_HOST"
    pve_token "$TEST_HOST"
    SSL_CERT_FILE=$work/ca-bundle.pem terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
  )
  local version restore_version=v2
  version=$(sed -n 's/^ *app_version: //p' apps/probe/app.yml)
  if [[ $GITHUB_EVENT_NAME == push ]]; then
    progress "Checking the pre-merge record on $version before backup"
    check "$version" read
    restore_version=$version
  else
    progress "Writing a record to $version"
    check "$version" write
    if [[ -n ${WAIT_FOR_MERGE:-} ]]; then return; fi
  fi
  progress "Backing up the record to Google Drive"
  guest sudo systemctl start homelab-backup.service
  progress "Backup complete, replacing the guest and restoring $restore_version"
  destroy_guest
  scripts/deploy.sh -e "@$work/backup.json" -e app_version="$restore_version"
  progress "Reading the restored record from $restore_version"
  check "$restore_version" read
  progress "Verified the restored record, removing the test backup and guest"
  guest sudo rclone --config /etc/homelab-rclone.conf purge "gdrive:$TEST_HOST/probe"
  destroy_guest
  echo 'PASS: restored the Google Drive backup into a fresh guest'
}
