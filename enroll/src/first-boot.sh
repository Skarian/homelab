#!/bin/sh
# Proxmox first-boot hook, served for one install generation. The native hook runs once,
# so it installs a service that retries enrollment until it succeeds, across reboots.
set -eu
umask 077
mkdir -p /var/lib/homelab-enroll
echo '__NONCE__' > /var/lib/homelab-enroll/nonce
cat > /usr/local/sbin/homelab-enroll <<'EOF'
#!/bin/bash
# Register this host's SSH keys and CA, join Tailscale with the issued key, report the device.
set -euo pipefail
umask 077
cd /var/lib/homelab-enroll
api() {
  curl -fsS -H "Authorization: Bearer $(cat nonce)" -H 'Content-Type: application/json' \
    --data-binary @- "__URL__/enroll/$1"
}
stage() {
  phase=$1
  echo "Starting $phase"
  printf '{"phase":"%s"}' "$phase" | api progress >/dev/null || true
}
failed() {
  echo "Enrollment failed at $phase (exit $1), systemd will retry" >&2
  python3 - "$phase" "$1" <<'PY' | api retry >/dev/null || true
import json, sys
phase, code = sys.argv[1:]
report = {"phase": phase, "code": int(code)}
# Only the public installer runs with stderr redirected. Never send enrollment credentials.
if phase in ("download", "install"):
    report["detail"] = open("installer.err", errors="replace").read()[-4096:]
json.dump(report, sys.stdout)
PY
}
trap 'failed "$?"' EXIT
if [ ! -s authkey ]; then
  stage register
  test -s /etc/pve/pve-root-ca.pem
  lsblk -J -d -o NAME,SERIAL,MODEL,SIZE,TRAN | python3 -c '
import glob, json, sys
keys = "".join(open(f).read() for f in sorted(glob.glob("/etc/ssh/ssh_host_*_key.pub")))
ca = open("/etc/pve/pve-root-ca.pem").read()
json.dump({"host_keys": keys, "ca": ca, "disks": json.load(sys.stdin)["blockdevices"]}, sys.stdout)' |
    api keys > authkey.new
  mv authkey.new authkey
fi
if ! command -v tailscale >/dev/null; then
  stage download
  curl -fsSL https://tailscale.com/install.sh -o install.sh 2>installer.err
  stage install
  # Tailscale refreshes every APT source. Keep the ISO's suite and signing key.
  {
    sed -i 's|https://enterprise\.proxmox\.com/debian/|http://download.proxmox.com/debian/|;
            /^Components:/s/enterprise/no-subscription/' \
      /etc/apt/sources.list.d/{pve-enterprise,ceph}.sources
    sh install.sh
  } 2>installer.err
  rm -f install.sh installer.err
fi
# The installer writes its DHCP lease as static. Keep the bridge and node name in sync.
if __DHCP__ && [ ! -f network-ready ]; then
  stage network
  command -v dhclient >/dev/null || apt-get install -y isc-dhcp-client
  cat > /etc/dhcp/dhclient-exit-hooks.d/homelab <<'HOOK'
if [ "$interface" = vmbr0 ] && [ -n "$new_ip_address" ]; then
  sed -i -E "/^[0-9.]+[[:space:]]+__NAME__\./s/^[0-9.]+/$new_ip_address/" /etc/hosts
fi
HOOK
  chmod 755 /etc/dhcp/dhclient-exit-hooks.d/homelab
  sed -i '/^iface vmbr0 inet static/,/^$/ {
    s/^iface vmbr0 inet static/iface vmbr0 inet dhcp/
    /^[[:space:]]*\(address\|gateway\)[[:space:]]/d
  }' /etc/network/interfaces
  # Keep the lease client independent of enrollment retries.
  systemd-run --property=Type=oneshot --remain-after-exit ifreload -a
  touch network-ready
fi
stage connect
tailscale up --auth-key=file:/var/lib/homelab-enroll/authkey --ssh --hostname='__NAME__'
stage confirm
tailscale status --json | python3 -c 'import json, sys; json.dump({"node_id": json.load(sys.stdin)["Self"]["ID"]}, sys.stdout)' |
  api joined
trap - EXIT
rm authkey
systemctl disable homelab-enroll.service
EOF
chmod 700 /usr/local/sbin/homelab-enroll
cat > /etc/systemd/system/homelab-enroll.service <<'EOF'
[Unit]
Description=Homelab enrollment
Wants=network-online.target
After=network-online.target pve-cluster.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/homelab-enroll
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
EOF
systemctl enable homelab-enroll.service
systemctl start --no-block homelab-enroll.service
