#!/bin/sh
# Stand-in for https://tailscale.com/install.sh on the rehearsal host. The
# address, device ID and SSH access work as after a real join, without a tailnet.
set -eu
apt-get update
cat > /usr/bin/tailscale <<'PY'
#!/usr/bin/python3
import json, subprocess, sys, urllib.request
from pathlib import Path
state = Path("/var/lib/tailscale-rehearsal.json")
def api(path, **data):
    request = urllib.request.Request("https://api.tailscale.com/rehearsal/" + path, json.dumps(data).encode(), {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(request, timeout=30))
def option(name):
    return next((a.split("=", 1)[1] for a in sys.argv if a.startswith(name + "=")), None)
def address(device):
    subprocess.run("ip link add tailscale0 type dummy; ip link set tailscale0 up", shell=True, stderr=subprocess.DEVNULL)
    subprocess.run(["ip", "address", "replace", device["addresses"][0] + "/32", "dev", "tailscale0"], check=True)
device = json.loads(state.read_text()) if state.exists() else None
command = sys.argv[1]
if command == "status":
    if device:
        print(json.dumps({"BackendState": "Running", "TailscaleIPs": device["addresses"], "Self": {"ID": device["nodeId"],
              "HostName": device["hostname"], "DNSName": device["name"] + ".", "TailscaleIPs": device["addresses"], "Online": True}}))
    else:
        print(json.dumps({"BackendState": "NeedsLogin", "TailscaleIPs": None, "Self": {"ID": "", "HostName": "", "DNSName": ""}}))
elif command == "up":
    assert "--ssh" in sys.argv
    key = option("--auth-key")
    if key.startswith("file:"):
        key = Path(key[5:]).read_text().strip()
    device = api("up", key=key, hostname=option("--hostname"))
    state.write_text(json.dumps(device))
    address(device)
elif command == "set":
    state.write_text(json.dumps(api("hostname", id=device["nodeId"], hostname=option("--hostname"))))
elif command == "start":
    if device:
        address(device)
else:
    sys.exit("tailscale stand-in does not support " + command)
PY
chmod 755 /usr/bin/tailscale
cat > /etc/systemd/system/tailscaled.service <<'UNIT'
[Unit]
After=network.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/tailscale start
[Install]
WantedBy=multi-user.target
UNIT
systemctl enable --now tailscaled
# Tailscale SSH authorizes by tailnet identity. Accept the runner and owner key here.
mkdir -p /root/.ssh
echo '__KEY__' > /root/.ssh/authorized_keys2
chmod 600 /root/.ssh/authorized_keys2
