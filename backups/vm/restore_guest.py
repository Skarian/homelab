"""Recover a new, disconnected VM on a Proxmox node. Nothing here starts a guest."""
import base64
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import socket
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import parse_qsl, urlsplit

import backup
import capacity
from capacity import MiB, positive, require

PRIVATE = Path("/etc/pve/priv/storage")
RESERVED = {9101, 9102} | capacity.PINNED_TEMPLATES
LINK = re.compile(r"(?:net|hostpci|usb|virtiofs|parallel)\d+")


class Refused(ValueError):
    """Checked and stopped before asking Proxmox to create anything."""


@contextmanager
def before_create():
    try:
        yield
    except subprocess.SubprocessError as exc:
        raise Refused(backup.failure(exc)) from exc
    except (OSError, RuntimeError, ValueError) as exc:
        raise Refused(str(exc)) from exc


def command(*args):
    return subprocess.check_output(args, stderr=subprocess.PIPE)


def inventory(path):
    url = urlsplit(path)
    args = []
    for key, value in parse_qsl(url.query):
        require(key == "path", "Unknown inventory query")
        args.extend(["--path", value])
    return backup.get("/" + url.path, *args)


@contextmanager
def temporary_store(job, access):
    # Never replace a target's normal writer or its key. Each recovery gets
    # its own short-lived PVE storage registration in the source namespace.
    store = "recover-" + job["id"]
    source = job["source"]
    server = access["server"]
    pin = access.get("fingerprint")
    if pin:
        require(server == "127.0.0.1" and re.fullmatch("(?:[A-F0-9]{2}:){31}[A-F0-9]{2}", pin),
                "Only the local test fixture accepts a certificate pin")
    else:
        require(re.fullmatch(r"backup\.(?:[a-z0-9-]+\.)+[a-z]{2,}", server), "Wrong backup endpoint")
    pw, enc = (PRIVATE / (store + suffix) for suffix in (".pw", ".enc"))
    require(not pw.exists() and not enc.exists() and
            all(s["storage"] != store for s in backup.get("/storage")), "Storage registration already exists")
    with TemporaryDirectory(dir="/run") as tmp:
        key = Path(tmp) / "key"
        key.write_bytes(base64.b64decode(access["key"], validate=True))
        fingerprint = json.loads(command("proxmox-backup-client", "key", "show", key,
                                         "--output-format", "json"))["fingerprint"]
        with before_create():
            command("pvesm", "add", "pbs", store, "--disable", "1", "--server", server,
                    "--datastore", "rehearsal" if pin else "homelab", "--port", "8007" if pin else "443",
                    "--username", "root@pam!" + source, "--namespace", source, "--encryption-key", key,
                    *(("--fingerprint", pin) if pin else ()))
        try:
            with before_create():
                pw.write_text(access["token"] + "\n")
                command("pvesm", "set", store, "--disable", "0")
                repo, actual = backup.repository(store, source, fingerprint)
            yield store, repo, actual
        finally:
            command("pvesm", "remove", store)
            require(not pw.exists() and not enc.exists(), "Recovery credential cleanup incomplete")


def validate(job):
    require(re.fullmatch("[0-9a-f]{32}", job["id"]), "Invalid restore request")
    for name in (job["source"], job["destination"]):
        require(re.fullmatch("[a-z][a-z0-9-]{0,62}", name), "Invalid node")
    require(job["destination"] == socket.gethostname().split(".")[0], "Wrong restore destination")
    match = re.fullmatch(r"vm/([1-9]\d{2,8})/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", job["snapshot"])
    require(match and int(match[1]) not in RESERVED, "Invalid source point")
    target = positive(job["target"])
    require(100 <= target <= 999999999 and target not in RESERVED and target != int(match[1]),
            "A new workload ID is required")
    require(re.fullmatch(r"[A-Za-z][A-Za-z0-9._-]{0,63}", job["storage"]), "Invalid destination store")
    return int(match[1])


def parse_config(text):
    config = {}
    for line in text.splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        key, sep, value = line.partition(":")
        require(sep and re.fullmatch("[a-zA-Z0-9_-]+", key) and key not in config, "Unrecognized VM config")
        config[key] = value.strip()
    require(not set(config).intersection({"args", "hookscript", "cicustom", "vmstate", "lock", "template"}) and
            "homelab-platform" not in config.get("tags", "").split(";"), "Unsupported or platform backup")
    return config


def removals(config):
    return sorted(k for k, v in config.items() if LINK.fullmatch(k) or
                  (re.fullmatch(r"serial\d+", k) and v != "socket"))


def admit(job, config, entries):
    required = backup.disks(config)
    backup.check_files(entries, required)
    images = {item["filename"]: positive(item["size"]) for item in entries if item["filename"].endswith(".img.fidx")}
    require(images.keys() == required, "Unexpected disk manifest")
    size = 0
    for port, drive in config.items():
        if not re.fullmatch(r"(?:scsi|sata|ide|virtio|efidisk|tpmstate)\d+", port):
            continue
        volume, *options = drive.split(",")
        if "media=cdrom" in options:
            require(volume == "none" or "cloudinit" in volume, "Detach external installation media")
            size += 4 * MiB
            continue
        device = "tpmstate0-backup" if port == "tpmstate0" else port
        declared = next((item[5:] for item in options if item.startswith("size=")), "")
        match = re.fullmatch(r"(\d+)([KMGT]?)", declared)
        require(match, "Unknown disk size")
        size += max(positive(int(match[1])) * capacity.DISK_UNITS[match[2]],
                    images[f"drive-{device}.img.fidx"], 4 * MiB)
    target, store = job["target"], job["storage"]
    current = capacity.inventory(inventory, job["destination"], [store])
    require(target not in current["guests"] and
            all(v.get("vmid") != target for v in current["stores"][store]["volumes"]), "Target ID in use")
    vm = {"cpu": [{"cores": int(config.get("cores", 1)), "sockets": int(config.get("sockets", 1))}],
          "memory": [{"dedicated": int(config.get("memory", "512").removeprefix("current=").split(",")[0])}]}
    capacity.check([{"actions": ["create"], "after": vm}], {store: size}, current)


def restore(job, access):
    os.umask(0o077)
    vmid = validate(job)
    node, target = "/nodes/" + job["destination"], str(job["target"])
    name = "restore-" + target
    path = node + "/qemu/" + target
    with temporary_store(job, access) as (store, repo, fingerprint):
        volume = store + ":backup/" + job["snapshot"]
        with before_create():
            found = [s for s in backup.get(node + "/storage/" + store + "/content", "--vmid", str(vmid))
                     if s["volid"] == volume and s.get("format") == "pbs-vm" and s.get("vmid") == vmid]
            require(len(found) == 1 and found[0].get("encrypted") == fingerprint, "Missing point or wrong key")
            entries = json.loads(subprocess.check_output([
                "proxmox-backup-client", "snapshot", "files", job["snapshot"], "--ns", job["source"],
                "--output-format", "json"], env=repo, stderr=subprocess.PIPE))
            config = parse_config(command("pvesm", "extractconfig", volume).decode())
            admit(job, config, entries)
        # Native restore with overrides applied before the VM can autostart.
        # No force, live-restore, source ID or source network is ever used.
        args = []
        for key in config:
            if re.fullmatch(r"net\d+", key):
                args.extend(["--" + key, "virtio,link_down=1"])
        command("pvesh", "create", node + "/qemu", "--vmid", target, "--archive", volume,
                "--storage", job["storage"], "--unique", "1", "--start", "0", "--onboot", "0",
                "--name", name, "--tags", "homelab-restore", *args)

        def stopped_copy():
            current = backup.get(path + "/config")
            require(current["name"] == name and current["tags"] == "homelab-restore"
                    and not current.get("onboot") and not current.get("lock") and
                    backup.get(path + "/status/current")["status"] == "stopped", "Restore not isolated")
            return current

        current = stopped_copy()
        remove = removals(current)
        if remove:
            command("qm", "set", target, "--digest", current["digest"], "--delete", ",".join(remove))
        final = stopped_copy()
        require(not removals(final) and backup.disks(final) == backup.disks(config) and
                all(vol.startswith(job["storage"] + ":") for _, vol in capacity.volumes(final)),
                "Unexpected restored disks or hardware")
    return {"isolated": True, "target": job["target"]}
