#!/usr/bin/python3
"""Run one serialized backup pass on a Proxmox VE host."""

import fcntl
from contextlib import redirect_stdout
import hashlib
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time
import traceback
from urllib.parse import urlsplit

STATE = Path("/var/lib/homelab")
REPORT = "vm-backup-report.json"  # The report still owed to the Worker.
COMPLETED = "vm-backup-completed"  # A pass has saved at least one point.
STARTED = time.monotonic()
# Below the unit's 18 hours, so the pass can still name the VM that hung.
PASS_SECONDS = 17 * 3600
RETIRE_SECONDS = 4 * 3600


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def get(path, *args):
    return json.loads(subprocess.check_output(["pvesh", "get", path, *args, "--output-format", "json"],
                                              stderr=subprocess.PIPE, timeout=600))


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


def settings(config):
    """Identify the VM's settings. Proxmox may add its own notes to meta at any write."""
    kept = {key: value for key, value in config.items() if key not in ("digest", "meta")}
    return hashlib.sha256(json.dumps(kept, sort_keys=True).encode()).hexdigest()


def restorable(config):
    """Match the settings that the documented restore refuses."""
    unsupported = sorted({"args", "hookscript", "cicustom"} & config.keys())
    for name, drive in config.items():
        if re.fullmatch(r"(scsi|sata|ide|virtio)\d+", name) and "media=cdrom" in drive.split(","):
            volume = drive.split(",")[0]
            if volume != "none" and "cloudinit" not in volume:
                unsupported.append(name)
    require(not unsupported, "homelab backup restore refuses a VM with " + ", ".join(unsupported) +
            ". Remove these settings from the VM and back it up again.")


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
                                             stderr=subprocess.PIPE, timeout=600))
    fingerprint = key["fingerprint"]
    require(fingerprint == backend["encryption-key"] == recovery_fingerprint, "Backup key fingerprint changed")
    repo = f"{backend['username']}@{backend['server']}:{backend.get('port', 8007)}:{backend['datastore']}"
    env = {"PATH": os.environ["PATH"], "HOME": "/root", "PBS_REPOSITORY": repo,
           "PBS_PASSWORD_FILE": str(base / (storage + ".pw"))}
    if backend.get("fingerprint"):
        env["PBS_FINGERPRINT"] = backend["fingerprint"]
    return env, fingerprint


def vzdump(vmid, storage, limit, log):
    command = ["vzdump", str(vmid), "--storage", storage, "--mode", "snapshot", "--remove", "0"]
    process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT)
    try:
        status = process.wait(timeout=limit)
    except subprocess.TimeoutExpired:
        # A normal stop lets vzdump cancel the QEMU job and unlock the VM.
        # Its worker has its own process group, so a forced stop needs both.
        process.terminate()
        try:
            process.wait(timeout=120)
        except subprocess.TimeoutExpired:
            for child in Path(f"/proc/{process.pid}/task/{process.pid}/children").read_text().split():
                try:
                    os.killpg(int(child), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            process.kill()
            process.wait()
        raise
    if status:
        raise subprocess.CalledProcessError(status, command)


def backup(node, storage, namespace, repo, fingerprint, vmid, limit):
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
            vzdump(vmid, storage, limit, log)
        except subprocess.SubprocessError as exc:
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
    ], env=repo, stderr=subprocess.PIPE, timeout=600))
    check_files(entries, expected)
    require(settings(get(path)) == settings(config), f"VM {vmid} changed during backup")
    print(f"Confirmed encrypted configuration and {len(expected)} disk(s) in {snapshot}", flush=True)
    return snapshot


def starts(node, vmid):
    return {task["upid"] for task in get(f"/nodes/{node}/tasks", "--vmid", str(vmid), "--source", "all", "--limit", "1000")
            if task["type"] in ("qmstart", "qmresume", "qmrollback")}


def unchanged(request):
    """Check a captured VM again immediately before Terraform deletes it."""
    vmid, node = request["vmid"], socket.gethostname().split(".")[0]
    require(request["node"] == node and type(vmid) is int, "Wrong retirement host")
    path = f"/nodes/{node}/qemu/{vmid}"
    current = get(path + "/config")
    require(get(path + "/status/current")["status"] == "stopped" and not current.get("lock") and
            settings(current) == request["settings"] and starts(node, vmid) <= set(request["starts"]),
            f"VM {vmid} was started or changed after its final backup")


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
    restorable(current)
    require(all(s["name"] == "current" for s in get(path + "/snapshot")),
            "Resolve local snapshots before retirement")
    storage = config["storage"]
    repo, fingerprint = repository(storage, node, config["recovery_fingerprint"])
    # Confirm access before stopping a writer. Do not hard-stop on a timeout.
    get(f"/nodes/{node}/storage/{storage}/content", "--vmid", str(vmid))
    status = lambda: get(path + "/status/current")["status"]
    if status() == "running":
        subprocess.run(["qm", "shutdown", str(vmid), "--timeout", "180"], stdout=sys.stdout, check=True)
    require(status() == "stopped" and settings(get(path + "/config")) == settings(current),
            "VM is still running or its configuration changed")
    started = starts(node, vmid)
    point = backup("/nodes/" + node, storage, node, repo, fingerprint, vmid, RETIRE_SECONDS)
    require(status() == "stopped", "VM restarted during retirement")
    return {"snapshot": point, "settings": settings(current), "starts": sorted(started)}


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


def share(remaining, guests):
    """Let a slow first backup use spare time, but hold up to an hour for each later VM."""
    return max(60, remaining - (guests - 1) * min(3600, remaining / guests))


def run(storage, namespace, recovery_fingerprint, platform, points, progress):
    node = "/nodes/" + socket.gethostname().split(".")[0]
    repo, fingerprint = repository(storage, namespace, recovery_fingerprint)
    guests = workloads(node, platform)
    if not guests:
        print("No workload VMs. No snapshot or success report.")
        return False
    failures = {}
    for index, vmid in enumerate(sorted(guests)):
        try:
            limit = share(STARTED + PASS_SECONDS - time.monotonic(), len(guests) - index)
            points.append(backup(node, storage, namespace, repo, fingerprint, vmid, limit))
            progress()
            restorable(get(f"{node}/qemu/{vmid}/config"))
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
    conn = HTTPSConnection(url.hostname, url.port or 443, timeout=30)
    try:
        conn.request("POST", url.path, result, {"Authorization": "Bearer " + config["token"]})
        response = conn.getresponse()
        if response.status != 200:
            reason = response.read().decode(errors="replace").replace(config["token"], "[redacted]")
            error = RuntimeError(f"Backup report failed with HTTP {response.status} {reason}")
            error.permanent = 400 <= response.status < 500 and response.status not in (408, 429)
            raise error
    finally:
        conn.close()


def save(result, points, message=None):
    payload = {"result": result, "points": points}
    if message:
        payload["diagnostic"] = {"message": message, "invocation": os.getenv("INVOCATION_ID")}
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    temporary = STATE / (REPORT + ".new")
    with os.fdopen(os.open(temporary, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600), "w") as file:
        json.dump({"saved": time.time(), "payload": payload}, file)
    temporary.replace(STATE / REPORT)


def deliver(destination, delays=(0, 10, 45, 90)):
    """Send the owed report. Keep it on disk until the Worker accepts it."""
    record = json.loads((STATE / REPORT).read_text())
    payload, hours = record["payload"], (time.time() - record["saved"]) / 3600
    if payload["result"] == "success" and hours > 1:
        # The Worker dates a success by its arrival. Never let an old one look fresh.
        payload.update(result="failed", diagnostic={
            "message": f"The backup pass succeeded, but its report arrived {hours:.0f} hours late."})
    for delay in delays:
        time.sleep(delay)
        try:
            report(destination, json.dumps(payload))
            break
        except Exception as exc:
            if delay == delays[-1] or getattr(exc, "permanent", False):
                raise
            print("Retrying the backup report. " + failure(exc), file=sys.stderr)
    (STATE / REPORT).unlink(missing_ok=True)


def stopped(config):
    """systemd runs this after every pass, including one it had to kill."""
    if "report" not in config:
        return
    result = os.getenv("SERVICE_RESULT", "success")
    killed = result not in ("success", "exit-code")
    if killed:
        points = []
        if (STATE / REPORT).exists():
            points = json.loads((STATE / REPORT).read_text())["payload"]["points"]
        save("failed", points, f"systemd ended the backup pass before it finished ({result}). "
             f"{len(points)} VM(s) were saved first.")
    if (STATE / REPORT).exists():
        deliver(config["report"])


def main(config):
    destination, points = config.get("report"), []

    def progress(result="failed", message="The backup pass stopped before it finished."):
        if destination:
            save(result, points, message)

    if destination and (STATE / REPORT).exists():
        try:
            deliver(destination, (0,))
        except Exception as exc:
            print("Could not deliver the previous backup report. " + failure(exc), file=sys.stderr)
    progress()
    try:
        completed = run(config["storage"], config["namespace"], config["recovery_fingerprint"],
                        config.get("platform", []), points, progress)
    except Exception as exc:
        if destination:
            message = failure(exc)
            if destination.get("token"):
                message = message.replace(destination["token"], "[redacted]")
            progress(message=message)
            try:
                deliver(destination)
            except Exception as delivery:
                print("Also failed to report the backup. " + failure(delivery), file=sys.stderr)
        raise
    finally:
        if points:
            STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
            (STATE / COMPLETED).touch()
    if completed:
        progress("success", None)
        if destination:
            deliver(destination)
    else:
        (STATE / REPORT).unlink(missing_ok=True)


def configuration():
    return json.loads(Path("/etc/homelab/vm-backup.json").read_text())


if __name__ == "__main__":
    # These two never wait for a running pass.
    if sys.argv[1:] == ["--deliver"]:
        stopped(configuration())
        sys.exit()
    if sys.argv[1:] == ["--retire-check"]:
        unchanged(json.load(sys.stdin))
        print("{}")
        sys.exit()
    with open("/run/homelab-vm-backup.lock", "w") as lock:
        # Wait for any in-progress credential handoff. The timer unit bounds the wait.
        fcntl.flock(lock, fcntl.LOCK_EX)
        config = configuration()
        if sys.argv[1:] == ["--retire"]:
            # Only return the confirmed point and stopped state to the trusted caller.
            with redirect_stdout(sys.stderr):
                point = retire(config, json.load(sys.stdin))
            print(json.dumps(point))
        elif len(sys.argv) == 1:
            main(config)
        else:
            sys.exit("Unknown backup operation")
