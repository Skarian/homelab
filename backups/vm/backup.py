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
import tempfile
import traceback
from urllib.parse import urlsplit


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def get(path, *args):
    return json.loads(subprocess.check_output(["pvesh", "get", path, *args, "--output-format", "json"],
                                              stderr=subprocess.PIPE))


def failure(exc):
    chain, seen = [], set()
    while exc and id(exc) not in seen:
        seen.add(id(exc))
        chain.append(describe(exc))
        exc = exc.__cause__ or (None if exc.__suppress_context__ else exc.__context__)
    return "\nCaused by ".join(chain)


def describe(exc):
    # These tools can return credentials on stdout. Never serialize their argv,
    # environment, successful output or the backup configuration.
    frames = traceback.extract_tb(exc.__traceback__)
    source = " > ".join(f"{f.name}:{f.lineno}" for f in frames if f.filename == __file__)
    if isinstance(exc, subprocess.SubprocessError):
        cmd = getattr(exc, "cmd", None)
        tool = cmd[0] if cmd and isinstance(cmd, (tuple, list)) else "command"
        if isinstance(exc, subprocess.CalledProcessError):
            reason = f"{tool} exit {exc.returncode}"
        elif isinstance(exc, subprocess.TimeoutExpired):
            reason = f"{tool} timed out after {exc.timeout}s"
        else:
            reason = type(exc).__name__
        stderr = getattr(exc, "stderr", None)
        if stderr:
            reason += "\n" + (stderr.decode(errors="replace") if isinstance(stderr, bytes) else stderr)
    else:
        reason = f"{type(exc).__name__} {exc}"
    return (source + "\n" + reason).strip()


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
                                              base / (storage + ".enc"), "--output-format", "json"],
                                             stderr=subprocess.PIPE))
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
    # vzdump writes important errors on stdout as well as stderr. Keep the
    # complete task output in the journal and forward the failure lines.
    with tempfile.TemporaryFile() as log:
        try:
            subprocess.run(["vzdump", str(vmid), "--storage", storage, "--mode", "snapshot", "--remove", "0"],
                           stdout=log, stderr=subprocess.STDOUT, check=True)
        except subprocess.CalledProcessError as exc:
            log.seek(0)
            exc.stderr = b"".join(line for line in log if not line.startswith(b"INFO: ") or
                                  re.search(rb"(?i)fail|error|warning|abort", line))
            raise
        finally:
            log.seek(0)
            for line in log:
                print(line.decode(errors="replace"), end="")
    after = points()
    added = after.keys() - before.keys()
    require(len(added) == 1, f"Expected one completed backup for VM {vmid}")
    volume = added.pop()
    require(after[volume].get("encrypted") == fingerprint, "Unexpected backup key")
    snapshot = volume.removeprefix(storage + ":backup/")
    entries = json.loads(subprocess.check_output([
        "proxmox-backup-client", "snapshot", "files", snapshot, "--ns", namespace, "--output-format", "json"
    ], env=repo, stderr=subprocess.PIPE))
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
    failures = {}
    for vmid in sorted(guests):
        try:
            points.append(backup(node, storage, namespace, repo, fingerprint, vmid))
        except Exception as exc:
            failures[vmid] = f"VM {vmid} backup failed. {failure(exc)}"
            print(failures[vmid], file=sys.stderr)
    if failures:
        raise RuntimeError(f"Failed VM backups {list(failures)}\n" + "\n".join(failures.values()))
    require(guests == workloads(node, platform), "Workloads changed during the backup")
    return True


def report(config, result):
    url = urlsplit(config["url"])
    require(url.scheme == "https" and url.hostname and url.path.startswith("/backup/"), "Invalid backup report URL")
    conn = HTTPSConnection(url.hostname, url.port or 443, timeout=60)
    try:
        conn.request("POST", url.path, result, {"Authorization": "Bearer " + config["token"]})
        response = conn.getresponse()
        if response.status != 200:
            reason = response.read().decode(errors="replace").replace(config["token"], "[redacted]")
            raise RuntimeError(f"Backup report failed with HTTP {response.status} {reason}")
    finally:
        conn.close()


def main(config):
    points = []
    try:
        completed = run(config["storage"], config["namespace"], config["recovery_fingerprint"],
                        config.get("platform", []), points)
    except Exception as exc:
        if "report" in config:
            message = failure(exc)
            if config["report"].get("token"):
                message = message.replace(config["report"]["token"], "[redacted]")
            detail = {"message": message, "invocation": os.getenv("INVOCATION_ID")}
            try:
                report(config["report"], json.dumps({"result": "failed", "points": points, "diagnostic": detail}))
            except Exception as delivery:
                print("Also failed to report the backup. " + failure(delivery), file=sys.stderr)
        raise
    if completed and "report" in config:
        report(config["report"], json.dumps({"result": "success", "points": points}))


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
