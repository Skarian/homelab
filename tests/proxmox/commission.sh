#!/usr/bin/env bash
# One real virtual node, a local vault double and no provider permissions.
(
  set -euo pipefail
  umask 077
  simulated=$(mktemp -d)
  trap 'rm -rf -- "$simulated"' EXIT
  ip=$(node ip -j -4 addr show vmbr0 | jq -er '.[0].addr_info[0].local')
  dashboard management "echo '$ip pve1.lab.test' | sudo tee -a /etc/hosts >/dev/null"
  PYTHONPATH=tests python3 -B -c 'import recovery;print(recovery.CLI)' > "$simulated/op"
  chmod 700 "$simulated/op"
  cd "$simulated"
  mkdir -p nodes/pve1
  ln -s "$workdir/platform" nodes/pve1/platform
  sed "s/^Host $HOMELAB_NODE$/Host pve1/" "$HOMELAB_SSH_CONFIG" > nodes/pve1/ssh_config
  printf 'pve1\t127.0.0.1\n' > hosts.tsv
  echo '{"hosts":{"pve1":{"name":"pve1","address":"127.0.0.1","generation":1,"state":"joined"}}}' > records.json
  echo '[]' > db.json
  export PATH=$PWD:$PATH DOMAIN=lab.test HOMELAB_TEST_DETAILS=true OP_SERVICE_ACCOUNT_TOKEN=fake MODE="" LAB_PLATFORM=true
  unset LAB_VM_BACKUP LAB_DASHBOARDS LAB_SSO
  export RECOVERY_VAULT_ID=vvvvvvvvvvvvvvvvvvvvvvvvvv
  # Every host has its read-only login before any platform registration.
  python3 -B "$repo/deploy/commission.py" --readers "$PWD"
  MODE=readonly python3 -B "$repo/deploy/commission.py" --readers "$PWD"
  jq -e 'length == 1 and .[0].title == "Proxmox pve1 homelab-agent@pve!g1"' db.json
  # Simulate disconnection after the provider issued its one-time value.
  if MODE=before-save python3 -B "$repo/deploy/commission.py" "$PWD"; then exit 1; fi
  jq -e 'length == 3 and .[2].fields[1].value == "pending:homelab"' db.json
  python3 -B "$repo/deploy/commission.py" "$PWD"
  jq -e 'length==4' db.json
  cp db.json issued
  MODE=readonly python3 -B "$repo/deploy/commission.py" "$PWD" | grep -F 'Updated 0 remotes.'
  cmp issued db.json
  if MODE=different python3 -B "$repo/deploy/commission.py" "$PWD"; then exit 1; fi
  echo "Verified native fleet access, credential reuse and mismatched login refusal"

  # A diskless VM is enough for the full noVNC handshake. Never open a
  # platform VM's console or expose the test ticket outside management.
  node qm create 9198 --name outside-test --memory 128 --onboot 0 --vga std
  node qm create 9199 --name console-test --memory 128 --onboot 0 --vga std
  node qm start 9198
  node qm start 9199
  cat > "$TF_DIR/console.tf" <<'TF'
resource "proxmox_virtual_environment_pool_membership" "console" {
  pool_id = "homelab-console"
  vm_id   = 9199
}
TF
  WORKLOAD_ONLY=1 "$repo/deploy/node.sh"
  MODE=readonly python3 -B "$repo/deploy/commission.py" "$PWD"
  PYTHONPATH="$repo/deploy" python3 -B "$repo/tests/proxmox/console.py"
  mv "$TF_DIR/console.tf" ./removed.tf
  WORKLOAD_ONLY=1 "$repo/deploy/node.sh"
  PYTHONPATH="$repo/deploy" python3 -B "$repo/tests/proxmox/console.py" withdrawn
  cmp issued db.json
  node qm stop 9199
  node qm destroy 9199
  node qm stop 9198
  node qm destroy 9198

  # Forward the private listener over the same pinned test connections.
  # The nested machines have no public certificates or Tailscale grants.
  guest=$workdir/platform/guest-ssh-config
  trap 'ssh -S "$PWD/node" -O exit pve1 || :; ssh -S "$PWD/guest" -O exit backup || :; rm -rf -- "$simulated"' EXIT
  ssh -fNM -S "$PWD/guest" -F "$guest" -o ExitOnForwardFailure=yes -L 127.0.0.1:9477:127.0.0.1:8007 backup
  ssh -fNM -S "$PWD/node" -F nodes/pve1/ssh_config -o ExitOnForwardFailure=yes -R 127.0.0.1:9477:127.0.0.1:9477 pve1
  dashboard backup 'sudo openssl x509 -in /etc/proxmox-backup/proxy.pem -noout -fingerprint -sha256' |
    cut -d= -f2 > fingerprint
  cp "$workdir/platform.json" nodes/pve1/
  printf '[proxmox]\npve1 ansible_user=root\n' > nodes/pve1/inventory.ini
  export PYTHONPATH=$repo/deploy
  BACKUP_SETUP=initialize python3 -B "$repo/tests/proxmox/gateway.py"
  jq -e 'length == 7' db.json
  cp db.json issued
  MODE=readonly python3 -B "$repo/tests/proxmox/gateway.py"
  cmp issued db.json
  node bash -se < "$repo/tests/backup/timer.sh" | grep -F 'No workload VMs.'
  # Back up a stopped guest through the commissioned writer. A completed
  # verification of an empty store would prove only that the scheduler ran.
  node qm create 9197 --name verify-test --onboot 0 --memory 128 --scsi0 local-lvm:1
  node bash -se < "$repo/tests/backup/timer.sh" |
    grep -F 'Confirmed encrypted configuration and 1 disk(s) in vm/9197/'
  # Run the very same pinned-SSH capture used by a reviewed Terraform removal.
  # The disposable guest is still present and stopped until capture succeeds.
  HOMELAB_SSH_CONFIG="$PWD/nodes/pve1/ssh_config" python3 -B - <<'PY'
import retire
point = retire.capture({"node": "pve1", "name": "verify-test", "vmid": 9197})
assert point["snapshot"].startswith("vm/9197/")
retire.confirm([point])
print("Verified an encrypted final retirement point through the commissioned writer")
PY
  node qm status 9197 | grep -Fx 'status: stopped'
  node pvesh get /nodes/pve1/storage/homelab-pbs/content --vmid 9197 --output-format json |
    jq -e '[.[] | select(.format == "pbs-vm" and .encrypted)] | length == 2'
  node qm destroy 9197
  dashboard backup 'sudo proxmox-backup-manager verify-job list --output-format json' |
    jq -e 'any(.[]; .id == "homelab" and ."outdated-after" == 21)'
  # Exercise the scheduler itself. A manual datastore verification uses
  # another task type and cannot clear a failed scheduled job.
  dashboard backup 'sudo proxmox-backup-manager verify-job run homelab' | grep -E '^verify .+:vm/9197/'
  dashboard backup 'sudo proxmox-backup-manager garbage-collection start homelab'
  node "cd /run/platform-report && python3 -B -c 'import json, report; print(json.dumps(report.appliance(\"backup\", 9102, {\"bridge\": True})))'" |
    jq -e '.ready and .verify == "ok" and .gc == "ok"'
  ssh -F "$guest" backup sudo bash -se < "$repo/tests/proxmox/writer.sh"
  MODE=readonly python3 -B "$repo/tests/proxmox/gateway.py"
  cmp issued db.json
  # Change both console logins and all API credentials in place. Interrupt
  # before promotion, then repeat with a read-only vault. Existing encrypted
  # points must remain readable through the same PBS namespace and key.
  export PLATFORM_ROTATION=0123456789abcdef0123456789abcdef ROTATION_ITEMS="$PWD/rotation-items"
  python3 -B "$repo/deploy/commission.py" "$PWD"
  python3 -B "$repo/tests/proxmox/gateway.py"
  cp db.json pending
  MODE=readonly python3 -B "$repo/deploy/commission.py" "$PWD"
  MODE=readonly python3 -B "$repo/tests/proxmox/gateway.py"
  cmp pending db.json
  python3 -B "$repo/deploy/rotation.py" confirm
  unset PLATFORM_ROTATION ROTATION_ITEMS
  jq -e --slurpfile before issued '
    . as $after | length == 7 and .[6] == $before[0][6] and all(range(6); . as $i |
      $after[$i].id == $before[0][$i].id and
      $after[$i].fields[1].value != $before[0][$i].fields[1].value)' db.json
  MODE=readonly python3 -B "$repo/deploy/commission.py" "$PWD"
  MODE=readonly python3 -B "$repo/tests/proxmox/gateway.py"
  node pvesh get /nodes/pve1/storage/homelab-pbs/content --vmid 9197 --output-format json |
    jq -e '[.[] | select(.format == "pbs-vm" and .encrypted)] | length == 2'
  cp db.json issued
  echo 'Verified rotation without changing login IDs, namespace or recovery key'
  # Reinstalling a host rotates its secret, not the PBS group owner or key.
  jq '.hosts.pve1.generation = 2' records.json > next.json
  mv next.json records.json
  python3 -B "$repo/tests/proxmox/gateway.py"
  jq -e --slurpfile first issued '
    length == 8 and .[:7] == $first[0] and (.[7].title | endswith(" g2")) and
    .[7].fields[1].value != .[5].fields[1].value' db.json
  MODE=readonly python3 -B "$repo/tests/proxmox/gateway.py"
  jq '.hosts.pve1.generation = 1' records.json > stale.json
  mv stale.json records.json
  if MODE=readonly python3 -B "$repo/tests/proxmox/gateway.py"; then exit 1; fi
  node 'systemctl disable --now homelab-vm-backup.timer && pvesm remove homelab-pbs'
  echo 'Verified private S3, encrypted storage, writer retirement, persistent keys and platform exclusions'
)
