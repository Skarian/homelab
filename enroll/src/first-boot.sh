#!/bin/sh
# Proxmox first-boot hook, served for one install generation. The native hook runs once,
# so it installs a service that retries enrollment until it succeeds, across reboots.
set -eu
umask 077
mkdir -p /var/lib/homelab-enroll
echo '__NONCE__' > /var/lib/homelab-enroll/nonce
cat > /usr/local/sbin/homelab-enroll <<'EOF'
#!/bin/sh
# Register this host's SSH keys and CA, join Tailscale with the issued key, report the device.
set -eu
cd /var/lib/homelab-enroll
api() {
  curl -fsS -H "Authorization: Bearer $(cat nonce)" -H 'Content-Type: application/json' \
    --data-binary @- "__URL__/enroll/$1"
}
phase=register
trap 'echo "Enrollment failed at $phase, systemd will retry" >&2
  echo "{\"phase\":\"$phase\"}" | api retry >/dev/null || true' EXIT
if [ ! -s authkey ]; then
  lsblk -J -d -o NAME,SERIAL,MODEL,SIZE,TRAN | python3 -c '
import glob, json, sys
keys = "".join(open(f).read() for f in sorted(glob.glob("/etc/ssh/ssh_host_*_key.pub")))
ca = open("/etc/pve/pve-root-ca.pem").read()
json.dump({"host_keys": keys, "ca": ca, "disks": json.load(sys.stdin)["blockdevices"]}, sys.stdout)' |
    api keys > authkey.new
  mv authkey.new authkey
fi
phase=install
command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh
phase=connect
tailscale up --auth-key=file:/var/lib/homelab-enroll/authkey --ssh --hostname='__NAME__'
phase=confirm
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
