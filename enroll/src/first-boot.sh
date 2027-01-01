#!/bin/sh
set -eu
umask 077
reason='See the first boot journal on this host'
refuse() { reason=$1; echo "First boot failed. $1" >&2; exit 1; }
# Nothing retries this part. Send one fixed reason if it stops early.
trap 'code=$?; [ "$code" = 0 ] || printf "{\"phase\":\"prepare\",\"code\":%s,\"detail\":\"%s\"}" "$code" "$reason" |
  curl -fsS --connect-timeout 10 --max-time 30 --retry 5 -H "Authorization: Bearer __NONCE__" \
    -H "Content-Type: application/json" --data-binary @- "__URL__/enroll/retry" >/dev/null || true' EXIT
# Leave the installer password locked until ordinary SSH is key-only.
install -d /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/00-homelab.conf <<'SSH'
PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
SSH
sshd -t || { rm -f /etc/ssh/sshd_config.d/00-homelab.conf; refuse 'sshd rejected the key-only configuration'; }
policy=$(sshd -T -C user=root,host=localhost,addr=127.0.0.1)
echo "$policy" | grep -Eq '^permitrootlogin (without-password|prohibit-password)$' || refuse 'sshd did not confirm key-only root login'
echo "$policy" | grep -qx 'passwordauthentication no' || refuse 'sshd did not disable password authentication'
echo "$policy" | grep -qx 'kbdinteractiveauthentication no' || refuse 'sshd did not disable keyboard-interactive authentication'
systemctl reload ssh.service
if getent shadow root | grep -q '^root:!\$6\$'; then passwd -u root; fi
getent shadow root | grep -q '^root:\$6\$' || refuse 'Recovery login is locked or the expected root hash is absent'
mkdir -p /var/lib/homelab-enroll
echo '__NONCE__' > /var/lib/homelab-enroll/nonce
cat > /usr/local/sbin/homelab-enroll <<'EOF'
#!/bin/bash
set -euo pipefail
umask 077
cd /var/lib/homelab-enroll
exec 3>&2
phase=register
: >phase.err
api() {
  curl -fsS --connect-timeout 10 --max-time 60 -H "Authorization: Bearer $(cat nonce)" -H 'Content-Type: application/json' \
    --write-out '%{stderr}Enrollment HTTP %{http_code} reference %header{x-homelab-error}\n' \
    --data-binary @- "__URL__/enroll/$1"
}
stage() {
  phase=$1
  echo "Starting $phase"
  printf '{"phase":"%s"}' "$phase" | api progress >/dev/null 2>&3 ||
    echo "Could not report the start of $phase (exit $?)" >&3
  exec 2>phase.err
}
failed() {
  exec 2>&3
  echo "Enrollment failed at $phase (exit $1, line $2), systemd will retry" >&2
  python3 - "$phase" "$1" "$2" <<'PY' | api retry >/dev/null || echo "Could not deliver retry details for $phase (exit $?)" >&3
import json, sys
from pathlib import Path
phase, code, line = sys.argv[1:]
report = {"phase": phase, "code": int(code)}
detail = Path("phase.err").read_text(errors="replace")
for path in map(Path, ("nonce", "authkey", "authkey.new")):
    if path.is_file() and (value := path.read_text(errors="replace").strip()):
        detail = detail.replace(value, "[redacted]")
print(detail, file=sys.stderr)
report["detail"] = "homelab-enroll line " + line + "\n" + detail
json.dump(report, sys.stdout)
PY
}
trap 'line=$LINENO' ERR
# systemd stops a stalled attempt. Leave through the EXIT trap to report it.
trap 'echo "Stopped by systemd after a time limit" >&2; exit 143' TERM
trap 'failed "$?" "${line:-unknown}"' EXIT
state=
if command -v tailscale >/dev/null; then
  stage connect
  state=$(timeout 30 tailscale status --json | python3 -c 'import json, sys; print(json.load(sys.stdin)["BackendState"])')
fi
if [[ $state != Running && ( $state == NeedsLogin || ! -s authkey ) ]]; then
  stage register
  timeout 30 sh -c 'until test -s /etc/pve/pve-root-ca.pem; do sleep 1; done' ||
    { code=$?; echo 'Waiting for /etc/pve/pve-root-ca.pem failed after 30 seconds' >&2; exit "$code"; }
  os_partition=$(lsblk -snro TYPE,FSTYPE,PARTUUID "$(findmnt -nro SOURCE /)" |
    awk '$1 == "part" && $2 == "LVM2_member" {print $3}')
  [[ -n $os_partition ]] || { echo 'The root filesystem has no LVM partition UUID' >&2; exit 1; }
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
  curl -fsSL --connect-timeout 10 --max-time 120 https://tailscale.com/install.sh -o install.sh
  stage install
  {
    sed -i 's|https://enterprise\.proxmox\.com/debian/|http://download.proxmox.com/debian/|;
            /^Components:/s/enterprise/no-subscription/' \
      /etc/apt/sources.list.d/{pve-enterprise,ceph}.sources
    # Finish packages from an attempt that was interrupted.
    dpkg --configure -a
    sh install.sh
  }
  rm -f install.sh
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
  timeout -k 10 180 tailscale up --timeout=150s --auth-key=file:/var/lib/homelab-enroll/authkey --ssh --hostname='__NAME__'
fi
stage confirm
timeout 30 tailscale status --json | python3 -c 'import json, sys; json.dump({"node_id": json.load(sys.stdin)["Self"]["ID"]}, sys.stdout)' |
  api joined
trap - ERR EXIT
exec 2>&3
rm -f authkey phase.err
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
TimeoutStartSec=30min
Restart=on-failure
RestartSec=30

[Install]
WantedBy=multi-user.target
EOF
systemctl enable homelab-enroll.service
systemctl start --no-block homelab-enroll.service
