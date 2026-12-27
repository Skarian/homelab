"""Configure one private PBS writer on the backup VM, over verified SSH."""

import configparser
import grp
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import sys
import tempfile
import time

from dashboard import Dashboard, require

BRIDGE = "homelab-bridge"
STATE = Path("/var/lib/homelab-bridge")
CONFIG = STATE / "rclone.conf"
ETC = Path("/etc/homelab-bridge")
CACHE = Path("/srv/homelabcache")
BACKEND = "type=s3,client=homelab,bucket=homelab"


def run(*args, data=None, timeout=120):
    result = subprocess.run(args, input=data, text=True, capture_output=True, timeout=timeout, check=True)
    return result.stdout.strip()


def drive_identity(config):
    parser = configparser.ConfigParser(interpolation=None)
    parser.read_string(config)
    require(parser.sections() == ["gdrive"] and not parser.defaults(), "Expected only gdrive")
    drive = parser["gdrive"]
    require(drive["type"] == "drive" and drive["scope"] == "drive.file" and drive.get("client_id") and
            drive.get("client_secret") and json.loads(drive["token"]).get("refresh_token"),
            "Require app-scoped OAuth with a dedicated client")
    return {k: v for k, v in drive.items() if k != "token"} | {"refresh": json.loads(drive["token"])["refresh_token"]}


def renew_drive(api, config, store_id, machine):
    """Accept fresh consent only for the same application, store and writer."""
    require(re.fullmatch("[a-z0-9]{26}", store_id) and CONFIG.exists(), "Missing original Drive setup")
    current = drive_identity(run("runuser", "-u", BRIDGE, "--", "cat", CONFIG))
    candidate = drive_identity(config)
    require({k: v for k, v in current.items() if k != "refresh"} ==
            {k: v for k, v in candidate.items() if k != "refresh"}, "Refusing a different backup client")
    if current != candidate:
        require(not api("nodes/localhost/tasks?running=true"), "Wait for running backup tasks")
        # Validate the new grant against the existing data before stopping the active bridge.
        user = ("runuser", "-u", BRIDGE, "--")
        new = run(*user, "mktemp", str(STATE / "consent.XXXXXXXX"))
        try:
            run(*user, "sh", "-ec", 'cat > "$1"', "sh", new, data=config)
            remote("gdrive:homelab-vm-" + store_id, "verify", True, machine, config=new)
            run("systemctl", "stop", BRIDGE)
            try:
                run(*user, "mv", "-T", "--", new, CONFIG)
            finally:
                run("systemctl", "start", BRIDGE)
        finally:
            run(*user, "rm", "-f", "--", new)
    else:
        # A prior attempt may have installed the new grant but lost the restart.
        run("systemctl", "start", BRIDGE)


def configure_bridge(config, store_id):
    require(re.fullmatch("[a-z0-9]{26}", store_id), "Invalid vault identity")
    root = "gdrive:homelab-vm-" + store_id
    identity = drive_identity(config)
    if CONFIG.exists():
        # rclone refreshes the short-lived token in place.
        current = run("runuser", "-u", BRIDGE, "--", "cat", CONFIG)
        require(drive_identity(current) == identity, "Drive identity changed")
    else:
        # Write as the service user. Root must never follow a link in its writable home.
        run("runuser", "-u", BRIDGE, "--", "sh", "-ec",
            'umask 077; set -C; cat > "$1"', "sh", CONFIG, data=config)
    ETC.mkdir(mode=0o750, exist_ok=True)
    group = grp.getgrnam(BRIDGE).gr_gid
    os.chown(ETC, 0, group)
    ETC.chmod(0o750)
    access = ETC / "access"
    cert, key = ETC / "s3.pem", ETC / "s3.key"
    if not access.exists():
        with tempfile.TemporaryDirectory(dir=ETC) as tmp:
            run("openssl", "req", "-x509", "-newkey", "rsa:3072", "-nodes", "-days", "3650",
                "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
                "-keyout", tmp + "/key", "-out", tmp + "/cert")
            for name, path in [("key", key), ("cert", cert)]:
                os.replace(tmp + "/" + name, path)
                os.chown(path, 0, group)
                path.chmod(0o640)
            tmp_access = Path(tmp) / "access"
            tmp_access.write_text(f"""STORE={root}\nRCLONE_AUTH_KEY='"homelab,{secrets.token_hex(32)}"'\n""")
            os.replace(tmp_access, access)
    match = re.fullmatch(r"""STORE=(\S+)\nRCLONE_AUTH_KEY='"homelab,([a-f0-9]{64})"'\n""", access.read_text())
    require(match and match[1] == root and access.stat().st_mode & 0o077 == 0, "Wrong bridge identity")
    fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert.read_text())).digest().hex(":")
    return root, match[2], fingerprint


def start_bridge():
    cert = ETC / "s3.pem"
    run("systemctl", "enable", "--now", BRIDGE)
    ctx = ssl.create_default_context(cafile=str(cert))
    for attempt in range(20):
        try:
            conn = http.client.HTTPSConnection("127.0.0.1", 9443, context=ctx, timeout=10)
            conn.request("GET", "/")
            require(conn.getresponse().status in (401, 403), "Anonymous object storage")
            conn.close()
            break
        except ConnectionRefusedError:
            if attempt == 19:
                raise
            time.sleep(1)


def remote(root, mode, existing, machine, *, config=CONFIG):
    require(re.fullmatch("[0-9a-f]{32}", machine), "Missing backup machine identity")

    def rclone(command, suffix, *args, **kwargs):
        return run("runuser", "-u", BRIDGE, "--", "/usr/local/bin/homelab-rclone", "--config", config,
                   command, root + suffix, *args, **kwargs)

    try:
        contents = json.loads(rclone("lsjson", ""))
    except subprocess.CalledProcessError as exc:
        if exc.returncode != 3 or mode != "initialize" or existing:
            raise
        contents = []
    if not contents:
        require(mode == "initialize" and not existing, "Refusing to silently initialize an empty backup location")
        rclone("rcat", "/owner", "--immutable", data=root)
    elif len(contents) == 1:
        require(mode == "initialize" and not existing and contents[0]["Name"] == "owner", "Incomplete backup location")
    else:
        expected = [("homelab", True), ("owner", False)]
        if len(contents) > 2:
            expected.append(("writer", False))
        require(sorted((f["Name"], f["IsDir"]) for f in contents) == expected,
                "Unexpected objects beside the datastore")
    require(rclone("cat", "/owner") == root, "Unrecognized backup location")
    if len(contents) < 2:
        rclone("mkdir", "/homelab")
    used = bool(json.loads(rclone("lsjson", "/homelab", "--max-depth", "1")))
    if existing:
        require(used, "Remote datastore has disappeared")
    else:
        require(mode == ("recover-fenced" if used else "initialize"), "Require explicit setup or fenced recovery")
    if len(contents) == 3:
        writer = rclone("cat", "/writer")
        require(re.fullmatch("[0-9a-f]{32}", writer), "Invalid writer identity")
        if writer == machine:
            return
        require(not existing and mode == "recover-fenced", "Another machine owns this datastore")
    else:
        require(not existing and not used, "Missing writer identity")
    # This is a boot guard, not a distributed lock. The previous server must
    # already be fenced. A second copy of the VM would also copy its machine-id.
    rclone("rcat", "/writer", data=machine)
    require(rclone("cat", "/writer") == machine and
            sum(f["Name"] == "writer" for f in json.loads(rclone("lsjson", ""))) == 1,
            "Could not confirm a unique writer")


def datastore(api, request):
    require(CACHE.is_mount() and run("findmnt", "-nro", "LABEL", str(CACHE)) == "homelab-cache",
            "Missing dedicated PBS cache")
    mode = request["mode"]
    require(mode in ("verify", "initialize", "recover-fenced"), "Invalid setup action")
    stores = {row["name"]: row for row in api("config/datastore")}
    existing = stores.get("homelab")
    path = str(CACHE / "store")
    if existing:
        require(existing["path"] == path and existing["backend"] == BACKEND, "Unmanaged datastore")
    machine = Path("/etc/machine-id").read_text().strip()
    if request.get("renew"):
        require(existing and mode == "verify", "Only an existing datastore can renew its Drive grant")
        renew_drive(api, request["drive"], request["store_id"], machine)
    root, secret, fingerprint = configure_bridge(request["drive"], request["store_id"])
    remote(root, mode, existing, machine)
    start_bridge()
    s3 = {"id": "homelab", "access-key": "homelab", "endpoint": "127.0.0.1", "port": 9443,
          "fingerprint": fingerprint, "path-style": True, "region": "us-east-1"}
    endpoints = {row["id"]: row for row in api("config/s3")}
    if "homelab" in endpoints:
        require(s3.items() <= endpoints["homelab"].items(), "Unexpected object storage endpoint")
    else:
        require(not existing, "Missing object storage endpoint")
        api("config/s3", "POST", {**s3, "secret-key": secret})
    if not existing:
        reuse = ("--reuse-datastore", "true", "--overwrite-in-use", "true") if mode == "recover-fenced" else ()
        run("proxmox-backup-manager", "datastore", "create", "homelab", path, "--backend", BACKEND,
            "--gc-schedule", "sun 13:00", *reuse, timeout=300)
    require(api("admin/datastore/homelab/status")["total"] > 0, "Unavailable datastore")
    verification(api)
    return {"ready": True}


def verification(api):
    # Recheck retained points within four weekly passes. Keep stricter jobs.
    days = 21
    job = next((j for j in api("config/verify") if j["id"] == "homelab"), None)
    if job is None:
        run("proxmox-backup-manager", "verify-job", "create", "homelab", "--store", "homelab",
            "--schedule", "sat 13:00", "--outdated-after", str(days))
        return
    require(job["store"] == "homelab" and job.get("schedule") and not job.get("ns")
            and job.get("max-depth") is None, "Unexpected verification job")
    age = job.get("outdated-after")
    if job.get("ignore-verified", True) and (age is None or age > days):
        run("proxmox-backup-manager", "verify-job", "update", "homelab", "--outdated-after", str(days))


def writer(api, request):
    node = request["node"]
    require(re.fullmatch("[a-z][a-z0-9-]{0,62}", node), "Invalid backup namespace")
    namespace = "admin/datastore/homelab/namespace"
    role = "DatastoreBackup"
    token = "root@pam!" + node
    endpoint = "access/users/root@pam/token"
    current = {x["tokenid"]: x for x in api(endpoint)}.get(token)
    if request["action"] == "inspect":
        return {"marker": current.get("comment", "") if current else None}
    reservation, generation = request["reservation"], request["generation"]
    require(re.fullmatch("homelab-[a-z0-9]{26}", reservation) and type(generation) is int and generation > 0,
            "Missing backup login reservation")
    marker = f"{reservation}:g{generation}"
    if request["action"] == "issue":
        if current:
            previous = request["previous"]
            require(previous and current.get("comment") == previous, "Unaccounted backup token")
            prior = re.fullmatch("homelab-[a-z0-9]{26}:g([1-9][0-9]*)", previous)
            require(prior and (previous == marker or int(prior[1]) < generation), "Unexpected backup generation")
            api(endpoint + "/" + node, "DELETE")
        return api(endpoint + "/" + node, "POST", {"comment": marker})
    require(request["action"] == "grant" and current and current.get("comment") == marker,
            "Missing or retired backup token")
    if node not in {item["ns"] for item in api(namespace)}:
        api(namespace, "POST", {"name": node})
    path = "/datastore/homelab/" + node
    grants = [g for g in api("access/acl") if g["ugid"] == token]
    if not grants:
        api("access/acl", "PUT", {"path": path, "role": role, "auth-id": token})
        grants = [g for g in api("access/acl") if g["ugid"] == token]
    require(len(grants) == 1 and grants[0]["path"] == path and grants[0]["roleid"] == role,
            "Expected a single namespace grant")
    return {"namespace": node, "empty": not api("admin/datastore/homelab/snapshots?ns=" + node)}


def main(request):
    os.umask(0o077)
    dashboard = Dashboard("backup")
    dashboard.admin(request["password"])
    action = datastore if request["action"] == "prepare" else writer
    return action(dashboard.api, request)


if __name__ == "__main__":
    json.dump(main(json.load(sys.stdin)), sys.stdout)
