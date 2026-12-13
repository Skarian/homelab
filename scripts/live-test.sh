#!/usr/bin/env bash
# Sourced only by run-lab.sh for an isolated GitHub-hosted trial.
work=${HOMELAB_WORKDIR:?}
boot_test_host() {
  echo "Preparing $TEST_HOST at $ENROLL_URL"
  enroll/build-iso.sh "$work/test.iso" "$ENROLL_URL/answer"
  until curl -sS -o /dev/null "$ENROLL_URL/hosts"; do sleep 5; done
  curl -fsS -X POST -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/open"
  truncate -s 64G "$work/os.raw"
  cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd "$work/vars.fd"
  qemu-system-x86_64 -machine q35,accel=kvm,smm=on -cpu host -smp 3 -m 5G -display none \
    -global driver=cfi.pflash01,property=secure,value=on \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
    -drive if=pflash,format=raw,file="$work/vars.fd" -drive if=virtio,format=raw,file="$work/os.raw" \
    -device qemu-xhci -drive if=none,id=usb,format=raw,readonly=on,file="$work/test.iso" \
    -device usb-storage,drive=usb -nic user,model=virtio-net-pci,romfile= &
  vm_pid=$!
  while kill -0 "$vm_pid"; do
    stage=$(curl -fsS -H "Authorization: Bearer $DEPLOY_TOKEN" "$ENROLL_URL/hosts" |
      jq -r --arg host "$TEST_HOST" '.hosts[$host].state // "waiting for USB"')
    echo "$TEST_HOST — $stage"
    if [[ $stage == joined ]]; then return; fi
    sleep 10
  done
  return 1
}

verify_test_guest() {
  export HOMELAB_SSH_CONFIG=$work/ssh_config HOMELAB_INVENTORY=$work/inventory.ini HOMELAB_NODE=$TEST_HOST
  export PVE_CA_FILE=$work/pve-ca.pem TF_VAR_pve_endpoint=https://$TEST_HOST.$DOMAIN:8006/
  source scripts/pve-token.sh
  guest() { ssh -F "$work/guest-ssh-config" probe "$@"; }
  check() { guest python3 - 127.0.0.1 "$1" "$TEST_HOST" "$2" < proxmox/tests/proxbase/check-app.py; }
  destroy_guest() (
    pve_token "$TEST_HOST"
    SSL_CERT_FILE=$work/ca-bundle.pem terraform -chdir="$TF_DIR" destroy -auto-approve -no-color
  )
  check v1 write
  guest sudo systemctl start homelab-backup.service
  destroy_guest
  scripts/deploy.sh -e "@$work/backup.json" -e app_version=v2
  check v2 read
  guest sudo rclone --config /etc/homelab-rclone.conf purge "gdrive:$TEST_HOST/probe"
  destroy_guest
  echo 'PASS: restored the Google Drive backup into a fresh guest'
}
