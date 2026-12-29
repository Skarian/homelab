"""Open a private TCP listener only for the expected appliance identity."""

import ipaddress
import json
from pathlib import Path
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

from dashboard import require


def command(*args):
    reply = subprocess.run(["tailscale", *args], timeout=105, capture_output=True, text=True)
    reply.check_returncode()
    return reply.stdout


def identity(status, hostname, suffix):
    if status.get("BackendState") == "NeedsLogin":
        return None
    device = status["Self"]
    require(status["BackendState"] == "Running" and device["Online"] and
            device["Tags"] == ["tag:" + hostname] and status["CurrentTailnet"]["MagicDNSSuffix"] == suffix and
            device["DNSName"] == f"{hostname}.{suffix}.", "Unexpected dashboard device or tailnet")
    address, = [ip for ip in device["TailscaleIPs"]
                if ipaddress.ip_address(ip) in ipaddress.ip_network("100.64.0.0/10")]
    return address


def state(hostname, suffix):
    for attempt in range(20):
        status = json.loads(command("status", "--json"))
        if status.get("BackendState") not in ("Starting", "NoState"):
            return identity(status, hostname, suffix)
        time.sleep(1)
    raise TimeoutError(f"Waiting for Tailscale after 20 checks. Last state {status.get('BackendState')}. "
                       f"Health {status.get('Health') or 'unavailable'}")


def configure(request):
    role = request["role"]
    require(role == socket.gethostname().split(".")[0], "Wrong platform VM")
    name, port = {"management": ("homelab-pdm", 8443), "backup": ("homelab-pbs", 8007)}[role]
    suffix = request["suffix"]
    address = state(name, suffix)
    if not address:
        if "key" not in request:
            return {"needs_login": True}
        with TemporaryDirectory(dir="/run") as directory:
            key = Path(directory) / "join"
            key.write_text(request["key"])
            command("up", "--timeout=90s", "--accept-routes=false", "--accept-dns=true", "--hostname=" + name,
                    "--auth-key=file:" + str(key))
        address = state(name, suffix)
        require(address, "Private network login failed")

    def serving():
        return json.loads(command("serve", "status", "--json"))

    expected = {"TCP": {"443": {"TCPForward": f"127.0.0.1:{port}"}}}
    if serving() in ({}, None):
        command("serve", "--bg", "--tcp=443", f"tcp://127.0.0.1:{port}")
    require(serving() == expected, "Check for an unrelated Serve or Funnel listener")
    return {"address": address}


if __name__ == "__main__":
    json.dump(configure(json.load(sys.stdin)), sys.stdout)
