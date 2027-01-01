"""Prepare encrypted per-host PBS storage. Run on the enrolled PVE host."""

import base64
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory

STORE = "homelab-pbs"
PRIV = Path("/etc/pve/priv/storage")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def run(*args, env=None):
    return subprocess.check_output(args, env=env, timeout=90, stderr=subprocess.PIPE)


def endpoint(path):
    return json.loads(run("pvesh", "get", path, "--output-format", "json"))


def fingerprint(path):
    return json.loads(run("proxmox-backup-client", "key", "show", path, "--output-format", "json"))["fingerprint"]


def attach(request, directory, *, busy=False):
    node = request["node"]
    require(node == socket.gethostname().split(".")[0] and re.fullmatch("[a-z][a-z0-9-]*", node),
            "Unexpected host")
    exists = any(s["storage"] == STORE for s in endpoint("/storage"))
    local_key = PRIV / (STORE + ".enc")
    key = directory / "key"
    if request["action"] == "key":
        require(not exists and not local_key.exists(), "Retrieve the existing key from the vault")
        run("proxmox-backup-client", "key", "create", key, "--kdf", "none")
        return {"key": base64.b64encode(key.read_bytes()).decode()}
    require(request["action"] == "attach", "Unexpected attachment request")
    server = request["server"]
    user = "root@pam!" + node
    port = 443
    pin = request.get("fingerprint")
    if pin:
        require(server == "127.0.0.1" and re.fullmatch("(?:[A-F0-9]{2}:){31}[A-F0-9]{2}", pin),
                "Only the loopback rehearsal uses a pinned proxy certificate")
        port = 9477
    else:
        require(re.fullmatch(r"backup\.(?:[a-z0-9-]+\.)+[a-z]{2,}", server), "Invalid backup endpoint")
    key.write_bytes(base64.b64decode(request["key"], validate=True))
    expected = fingerprint(key)
    spec = {"type": "pbs", "server": server, "port": port, "datastore": "homelab",
            "username": user, "namespace": node, "encryption-key": expected}
    if pin:
        spec["fingerprint"] = pin
    if exists:
        previous = endpoint("/storage/" + STORE)
        require(spec.items() <= previous.items() and previous.get("fingerprint") == pin
                and fingerprint(local_key) == expected, "Wrong storage, endpoint or backup key")
    else:
        require(not local_key.exists() and not (PRIV / (STORE + ".pw")).exists(), "Unclaimed local PBS credentials")
    password = directory / "token"
    password.write_text(request["token"])
    env = {"PATH": os.environ["PATH"], "HOME": "/root", "PBS_PASSWORD_FILE": str(password),
           "PBS_REPOSITORY": f"{user}@{server}:{port}:homelab"}
    if pin:
        env["PBS_FINGERPRINT"] = pin
    points = json.loads(run("proxmox-backup-client", "snapshot", "list", "--ns", node,
                            "--output-format", "json", env=env))
    # PBS lists a backup that is still running without a size or key.
    require(all(p.get("fingerprint") == expected for p in points if not busy or p.get("size") is not None),
            "A stored backup needs a different recovery key")
    stored = PRIV / (STORE + ".pw")
    replace = not stored.exists() or stored.read_text().strip() != request["token"]
    if busy:
        require(exists and not previous.get("disable") and not replace, "Cannot change storage during backup")
    if not exists:
        run("pvesm", "add", "pbs", STORE, "--server", server, "--port", str(port),
            "--username", user, "--datastore", "homelab", "--namespace", node, "--disable", "1",
            "--encryption-key", key, *(("--fingerprint", pin) if pin else ()))
    if replace:
        stored.write_text(request["token"] + "\n")
    if not exists or previous.get("disable"):
        run("pvesm", "set", STORE, "--disable", "0")
    require(spec.items() <= endpoint("/storage/" + STORE).items() and fingerprint(local_key) == expected,
            "Repository verification failed")
    require(endpoint(f"/nodes/{node}/storage/{STORE}/status")["active"], "Backup storage is unavailable")
    return {"storage": STORE, "namespace": node, "recovery_fingerprint": expected}


if __name__ == "__main__":
    os.umask(0o077)
    with open("/run/homelab-vm-backup.lock", "w") as lock, TemporaryDirectory(dir="/run") as directory:
        busy = False
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            busy = True
        json.dump(attach(json.load(sys.stdin), Path(directory), busy=busy), sys.stdout)
