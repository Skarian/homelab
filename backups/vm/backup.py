#!/usr/bin/python3
"""Run one serialized backup pass on a Proxmox VE host."""

import fcntl
from contextlib import redirect_stdout
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
from urllib.parse import urlsplit


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def get(path, *args):
    return json.loads(subprocess.check_output(["pvesh", "get", path, *args, "--output-format", "json"]))


def disks(config):
    required = set()
    for name, drive in config.items():
        if re.fullmatch(r"unused\d+", name):
            raise ValueError(f"Resolve detached disk {name} before relying on a VM backup")
        if not re.fullmatch(r"(scsi|sata|ide|virtio|efidisk|tpmstate)\d+", name):
            continue
        volume, *options = drive.split(",")
        if "media=cdrom" in options:
            continue
        require(":" in volume and not set(options).intersection({"backup=0", "backup=off", "backup=no", "backup=false"}),
                f"Missing backup coverage for {name}")
        device = "tpmstate0-backup" if name == "tpmstate0" else name
        required.add(f"drive-{device}.img.fidx")
    require(required, "No VM disks to back up")
    return required


def check_files(entries, expected):
    encrypted = {entry["filename"] for entry in entries
                 if entry.get("crypt-mode") == "encrypt" and entry.get("size", 0) > 0}
    missing = (expected | {"qemu-server.conf.blob"}) - encrypted
    require(not missing, "Missing or unencrypted backup files " + ", ".join(sorted(missing)))


def repository(storage, namespace, recovery_fingerprint):
    require(re.fullmatch(r"[A-Za-z][A-Za-z0-9._-]*", storage), "Invalid backup storage")
    backend = get("/storage/" + storage)
    require(backend["type"] == "pbs" and not backend.get("disable") and backend.get("namespace") == namespace
            and namespace and backend.get("encryption-key"), "Expected an enabled, encrypted per-host PBS namespace")
    base = Path("/etc/pve/priv/storage")
    key = json.loads(subprocess.check_output(["proxmox-backup-client", "key", "show",
                                              base / (storage + ".enc"), "--output-format", "json"]))
    fingerprint = key["fingerprint"]
    require(fingerprint == backend["encryption-key"] == recovery_fingerprint, "Backup key fingerprint changed")
    repo = f"{backend['username']}@{backend['server']}:{backend.get('port', 8007)}:{backend['datastore']}"
    env = {"PATH": os.environ["PATH"], "HOME": "/root", "PBS_REPOSITORY": repo,
           "PBS_PASSWORD_FILE": str(base / (storage + ".pw"))}
    if backend.get("fingerprint"):
        env["PBS_FINGERPRINT"] = backend["fingerprint"]
    return env, fingerprint


def backup(node, storage, namespace, repo, fingerprint, vmid):
    def points():
        return {s["volid"]: s for s in get(f"{node}/storage/{storage}/content", "--vmid", str(vmid))
                if s["format"] == "pbs-vm" and s["vmid"] == vmid}

    path = f"{node}/qemu/{vmid}/config"
    config = get(path)
    require(not config.get("lock"), f"VM {vmid} is busy")
    expected = disks(config)
    before = points()
    subprocess.run(["vzdump", str(vmid), "--storage", storage, "--mode", "snapshot", "--remove", "0"],
                   stdout=sys.stdout, check=True)
    after = points()
    added = after.keys() - before.keys()
    require(len(added) == 1, f"Expected one completed backup for VM {vmid}")
    volume = added.pop()
    require(after[volume].get("encrypted") == fingerprint, "Unexpected backup key")
    snapshot = volume.removeprefix(storage + ":backup/")
    entries = json.loads(subprocess.check_output([
        "proxmox-backup-client", "snapshot", "files", snapshot, "--ns", namespace, "--output-format", "json"
    ], env=repo))
    check_files(entries, expected)
    require(get(path)["digest"] == config["digest"], f"VM {vmid} changed during backup")
    print(f"Confirmed encrypted configuration and {len(expected)} disk(s) in {snapshot}", flush=True)
    return snapshot


def retire(config, request):
    """Capture the final quiescent point before a saved Terraform delete."""
    vmid, name = request["vmid"], request["name"]
    node = socket.gethostname().split(".")[0]
    require(config["namespace"] == request["node"] == node, "Wrong retirement host")
    require(type(vmid) is int and 100 <= vmid <= 999999999 and vmid not in (9001, 9002, 9003, 9101, 9102)
            and vmid not in config.get("platform", []), "Reserved VM")
    require(name and name not in ("management", "backup"), "Invalid workload name")
    path = f"/nodes/{node}/qemu/{vmid}"
    current = get(path + "/config")
    require(current.get("name") == name and not current.get("lock") and not current.get("template")
            and not current.get("protection") and
            not {"homelab-platform", "homelab-restore"}.intersection(current.get("tags", "").split(";")),
            "Retirement identity or protection changed")
    disks(current)
    require(all(s["name"] == "current" for s in get(path + "/snapshot")),
            "Resolve local snapshots before retirement")
    storage = config["storage"]
    repo, fingerprint = repository(storage, node, config["recovery_fingerprint"])
    # Confirm access before stopping a writer. Do not hard-stop on a timeout.
    get(f"/nodes/{node}/storage/{storage}/content", "--vmid", str(vmid))
    status = lambda: get(path + "/status/current")["status"]
    if status() == "running":
        subprocess.run(["qm", "shutdown", str(vmid), "--timeout", "180"], stdout=sys.stdout, check=True)
    require(status() == "stopped" and get(path + "/config")["digest"] == current["digest"],
            "VM is still running or its configuration changed")
    point = backup("/nodes/" + node, storage, node, repo, fingerprint, vmid)
    require(status() == "stopped", "VM restarted during retirement")
    return point


def workloads(node, platform):
    guests = set()
    for vm in get(node + "/qemu"):
        if vm.get("template"):
            continue
        if "homelab-platform" in vm.get("tags", "").split(";"):
            require(vm["vmid"] in platform, "Unrecognized platform VM")
            continue
        if vm.get("tags") == "homelab-restore" and vm.get("name") == f"restore-{vm['vmid']}" and vm["status"] == "stopped":
            # Forensic copies are neither production workloads nor replacement writers.
            continue
        guests.add(vm["vmid"])
    return guests


def run(storage, namespace, recovery_fingerprint, platform, points):
    node = "/nodes/" + socket.gethostname().split(".")[0]
    repo, fingerprint = repository(storage, namespace, recovery_fingerprint)
    guests = workloads(node, platform)
    if not guests:
        print("No workload VMs. No snapshot or success report.")
        return False
    failures = []
    for vmid in sorted(guests):
        try:
            points.append(backup(node, storage, namespace, repo, fingerprint, vmid))
        except (AttributeError, KeyError, OSError, RuntimeError, TypeError, ValueError, subprocess.SubprocessError) as exc:
            print(f"VM {vmid} backup failed. {exc}", file=sys.stderr)
            failures.append(vmid)
    require(not failures, f"Failed VM backups {failures}")
    require(guests == workloads(node, platform), "Workloads changed during the backup")
    return True


def report(config, result):
    url = urlsplit(config["url"])
    require(url.scheme == "https" and url.hostname and url.path.startswith("/backup/"), "Invalid backup report URL")
    conn = HTTPSConnection(url.hostname, url.port or 443, timeout=60)
    try:
        conn.request("POST", url.path, result, {"Authorization": "Bearer " + config["token"]})
        response = conn.getresponse()
        require(response.status == 200, f"Backup report failed with HTTP {response.status}")
    finally:
        conn.close()


def main(config):
    result = "failed"
    points = []
    try:
        completed = run(config["storage"], config["namespace"], config["recovery_fingerprint"],
                        config.get("platform", []), points)
        result = "success" if completed else None
    finally:
        if result and "report" in config:
            report(config["report"], json.dumps({"result": result, "points": points}))


if __name__ == "__main__":
    with open("/run/homelab-vm-backup.lock", "w") as lock:
        # Wait for any in-progress credential handoff. The timer unit bounds the wait.
        fcntl.flock(lock, fcntl.LOCK_EX)
        config = json.loads(Path("/etc/homelab/vm-backup.json").read_text())
        if sys.argv[1:] == ["--retire"]:
            # Only return the confirmed snapshot to the trusted caller.
            with redirect_stdout(sys.stderr):
                point = retire(config, json.load(sys.stdin))
            print(json.dumps({"snapshot": point}))
        elif len(sys.argv) == 1:
            main(config)
        else:
            sys.exit("Unknown backup operation")
