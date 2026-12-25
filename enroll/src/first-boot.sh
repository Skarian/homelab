#!/bin/sh
set -eu
umask 077
# Leave the installer password locked until ordinary SSH is key-only.
install -d /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/00-homelab.conf <<'SSH'
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
SSH
sshd -t || { rm -f /etc/ssh/sshd_config.d/00-homelab.conf; exit 1; }
policy=$(sshd -T -C user=root,host=localhost,addr=127.0.0.1)
echo "$policy" | grep -Eq '^permitrootlogin (without-password|prohibit-password)$'
echo "$policy" | grep -qx 'passwordauthentication no'
echo "$policy" | grep -qx 'kbdinteractiveauthentication no'
systemctl reload ssh.service
if getent shadow root | grep -q '^root:!\$6\$'; then passwd -u root; fi
getent shadow root | grep -q '^root:\$6\$'
mkdir -p /var/lib/homelab-enroll
echo '__NONCE__' > /var/lib/homelab-enroll/nonce
cat > /usr/local/sbin/homelab-enroll <<'EOF'
#!/bin/bash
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
if phase in ("download", "install"):
    report["detail"] = open("installer.err", errors="replace").read()[-4096:]
json.dump(report, sys.stdout)
PY
}
trap 'failed "$?"' EXIT
state=
if command -v tailscale >/dev/null; then
  stage connect
  state=$(tailscale status --json | python3 -c 'import json, sys; print(json.load(sys.stdin)["BackendState"])')
fi
if [[ $state != Running && ( $state == NeedsLogin || ! -s authkey ) ]]; then
  stage register
  timeout 30 sh -c 'until test -s /etc/pve/pve-root-ca.pem; do sleep 1; done'
  os_partition=$(lsblk -snro TYPE,FSTYPE,PARTUUID "$(findmnt -nro SOURCE /)" |
    awk '$1 == "part" && $2 == "LVM2_member" {print $3}')
  [[ -n $os_partition ]]
  lsblk -J -d -o NAME,SERIAL,MODEL,SIZE,TRAN | python3 -c '
import glob, json, sys
keys = "".join(open(f).read() for f in sorted(glob.glob("/etc/ssh/ssh_host_*_key.pub")))
ca = open("/etc/pve/pve-root-ca.pem").read()
json.dump({"host_keys": keys, "ca": ca, "os_partition": sys.argv[1], "disks": json.load(sys.stdin)["blockdevices"]}, sys.stdout)' "$os_partition" |
    api keys > authkey.new
  mv authkey.new authkey
fi
if ! command -v tailscale >/dev/null; then
  stage download
  curl -fsSL https://tailscale.com/install.sh -o install.sh 2>installer.err
  stage install
  {
    sed -i 's|https://enterprise\.proxmox\.com/debian/|http://download.proxmox.com/debian/|;
            /^Components:/s/enterprise/no-subscription/' \
      /etc/apt/sources.list.d/{pve-enterprise,ceph}.sources
    sh install.sh
  } 2>installer.err
  rm -f install.sh installer.err
fi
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
  systemd-run --property=Type=oneshot --remain-after-exit ifreload -a
  touch network-ready
fi
if [[ $state != Running ]]; then
  stage connect
  tailscale up --auth-key=file:/var/lib/homelab-enroll/authkey --ssh --hostname='__NAME__'
fi
stage confirm
tailscale status --json | python3 -c 'import json, sys; json.dump({"node_id": json.load(sys.stdin)["Self"]["ID"]}, sys.stdout)' |
  api joined
trap - EXIT
rm -f authkey
systemctl disable homelab-enroll.service
EOF
chmod 700 /usr/local/sbin/homelab-enroll
cat > /etc/systemd/system/homelab-enroll.service <<'EOF'
[Unit]
Description=Homelab enrollment
Wants=network-online.target
After=network-online.target pve-cluster.service tailscaled.service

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
