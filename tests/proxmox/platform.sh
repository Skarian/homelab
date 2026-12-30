#!/usr/bin/env bash
# Sourced by connected.sh on a fresh, isolated Proxmox host.
setup_node trial
export LAB_VM_BACKUP=true LAB_SSO=true LAB_DASHBOARDS=true
cp "$repo/terraform/platform.tf" "$TF_DIR/"
sed 's/= null/= "pve1"/g' "$repo/terraform/placement.tf" > "$TF_DIR/placement.tf"
"$repo/deploy/node.sh"
tokens_gone
jq -e '. == {management:9101,backup:9102}' "$workdir/platform.json"
test ! -e "$workdir/guest-ssh-config"

dashboard() { ssh -n -F "$workdir/platform/guest-ssh-config" "$@"; }
test_services() {
  local role port pem ip timer
  dashboard management 'tsidp -version && test ! -e /etc/homelab-idp.json && ! systemctl is-active --quiet homelab-idp'
  for role in management backup; do
    dashboard "$role" 'systemctl is-active tailscaled.service'
    if [[ $role == management ]]; then
      port=8443 pem=/etc/proxmox-datacenter-manager/auth/api.pem timer=proxmox-datacenter-manager
    else
      port=8007 pem=/etc/proxmox-backup/proxy.pem timer=proxmox-backup
      dashboard backup 'mountpoint -q /srv/homelabcache && test "$(findmnt -n -o LABEL /srv/homelabcache)" = homelab-cache'
    fi
    dashboard "$role" "systemctl is-active $timer-daily-update.timer"
    dashboard "$role" "sudo curl -fsS --max-time 15 --cacert $pem https://127.0.0.1:$port/" > "$workdir/$role.html"
    grep -i '<title>.*Proxmox' "$workdir/$role.html"
    grep -iq '<script' "$workdir/$role.html"
    dashboard "$role" "sudo curl -fsS --max-time 15 --cacert $pem https://127.0.0.1:$port/api2/json/access/domains" |
      jq -e 'any(.data[]; .realm=="pam")'
    ip=$(node homelab-ip "$role")
    node "timeout 5 bash -c 'exec 3<>/dev/tcp/$ip/22'"
    if node "timeout 5 bash -c 'exec 3<>/dev/tcp/$ip/$port'"; then
      echo "$role exposed port $port to the LAN" >&2
      exit 1
    fi
    echo "$role passed TLS from loopback and refused access on its LAN address"
  done
}
test_services
for role in management backup; do
  dashboard "$role" 'sudo apt-get update -qq -o APT::Update::Error-Mode=any'
  dashboard "$role" 'cat /proc/sys/kernel/random/boot_id' > "$workdir/$role.boot"
done
ANSIBLE_CONFIG="$repo/proxmox/ansible.cfg" ANSIBLE_SSH_ARGS="-F $workdir/platform/guest-ssh-config" \
  ansible -i "$workdir/platform/hosts.ini" platform -b -m reboot -a 'reboot_timeout=480'
"$repo/deploy/node.sh" | tee "$workdir/repeat"
jq -e 'all(.resource_changes[]; .change.actions==["no-op"])' "$workdir/plan.json"
for role in management backup; do
  grep -E "^$role +: .*changed=0 +.*failed=0" "$workdir/repeat"
  dashboard "$role" 'cat /proc/sys/kernel/random/boot_id' > "$workdir/$role.reboot"
  if cmp -s "$workdir/$role.boot" "$workdir/$role.reboot"; then exit 1; fi
done
test_services
# Refresh only Debian's signed indexes on this disposable host. It has no
# subscription for the enterprise repositories shipped with the installer.
node 'apt-get update -qq -o Dir::Etc::sourcelist=/etc/apt/sources.list.d/debian.sources \
  -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=false -o APT::Update::Error-Mode=any' </dev/null
node 'install -d -m 0700 /run/platform-report && cat > /run/platform-report/report.py' \
  < "$repo/proxmox/health/report.py"
health() {
  node "cd /run/platform-report && python3 -B -c 'import json,report,sys; print(json.dumps(report.collect(dict(platform=json.load(sys.stdin)))))'" \
    < "$workdir/platform.json"
}
health | jq -e '
  def counts: (.updates | type) == "number" and (.security | type) == "number";
  counts and all(.appliances.management, .appliances.backup; .ready and counts)'
source "$fixture/commission.sh"
WORKLOAD_ONLY=1 "$repo/deploy/node.sh" | tee "$workdir/workloads"
if grep -q 'Preparing platform machines' "$workdir/workloads"; then exit 1; fi
node qm shutdown 9102 --timeout 180
"$repo/deploy/node.sh" | tee "$workdir/paused"
grep -Fx 'Leaving stopped backup (VM 9102) untouched' "$workdir/paused"
node qm status 9102 | grep -Fx 'status: stopped'
health | jq -e '.appliances.management.ready and (.appliances | has("backup")) and .appliances.backup == null'
node qm status 9102 | grep -Fx 'status: stopped'
dashboard management 'systemctl is-active proxmox-datacenter-api'
tokens_gone
destroy
