"""Claim and execute a private homelab CLI restore request on protected main."""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
from tempfile import TemporaryDirectory

from diagnostics import protect, remote, report
from enrollment import enrollment
import recovery
from review import read_host

ROOT = Path(__file__).resolve().parents[1]
# Send exactly this checkout's modules over pinned SSH. systemd keeps cleanup
# running if the runner disconnects. Neither credentials nor VM details are argv.
LAUNCHER = """
import json, os, sys, tempfile
from pathlib import Path
os.umask(0o077)
data = json.load(sys.stdin)
with tempfile.TemporaryDirectory(dir='/run') as work:
    for module in ('backup', 'restore_guest', 'capacity', 'devices'):
        (Path(work) / (module + '.py')).write_text(data['modules'][module])
    sys.path.insert(0, work)
    import restore_guest
    try:
        result = restore_guest.restore(data['job'], data['access'])
    except restore_guest.Refused as exc:
        result = {'refused': str(exc)}
    json.dump(result, sys.stdout)
"""


class Refused(ValueError):
    """The host stopped the restore before creating anything."""


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def deliver(ssh, job, access):
    modules = {name: (ROOT / directory / (name + ".py")).read_text(encoding="utf-8")
               for name, directory in (("backup", "backups/vm"), ("restore_guest", "backups/vm"),
                                       ("capacity", "deploy"), ("devices", "deploy"))}
    protect(access)
    payload = json.dumps({"modules": modules, "job": job, "access": access}).encode()
    command = "systemd-run --quiet --pipe --wait --collect python3 -IB -c " + shlex.quote(remote(LAUNCHER))
    env = {k: os.environ[k] for k in ("PATH", "HOME", "SSH_AUTH_SOCK") if k in os.environ}
    try:
        result = subprocess.run([*ssh, command], input=payload, env=env, capture_output=True, check=True)
    except subprocess.CalledProcessError as exc:
        # Paths, request data, backup details and the provider's error stay private.
        frames = re.findall(rb'/(restore_guest|capacity|backup)\.py", line ([0-9]+)', exc.stderr or b"")
        for source, line in frames[-4:]:
            print(f"Restore stopped in {source.decode()}.py at line {line.decode()}", file=sys.stderr)
        raise
    reply = json.loads(result.stdout)
    if "refused" in reply:
        raise Refused(reply["refused"])
    require(reply == {"isolated": True, "target": job["target"]},
            "The guest did not confirm isolation at the requested target ID")


def access_for(vault, job, writer, domain):
    source = job["source"]
    require(re.fullmatch("[a-z][a-z0-9-]{0,62}", source) and re.fullmatch("[a-z0-9]{26}", vault)
            and re.fullmatch("[a-f0-9]{32}", writer["machine"])
            and type(writer["generation"]) is int and writer["generation"] > 0,
            "Invalid backup source, vault ID or writer generation")

    def existing(title, username, pattern):
        item = recovery.find(vault, title)
        require(item and re.fullmatch("[a-z0-9]{26}", item), f"Missing or invalid recovery item for {title}")
        return recovery.password(recovery.op(vault, "get", item, "--reveal"), vault, title, item, username, pattern)

    # Restore must never invent a replacement encryption key or rotate the writer.
    key = existing("Proxmox backup key " + source, source, r"[a-zA-Z0-9+/]{80,4096}={0,2}")
    title = f"Proxmox backup writer {source} {writer['machine']} g{writer['generation']}"
    token = existing(title, "root@pam!" + source, r"[a-zA-Z0-9_-]{24,128}")
    return {"server": "backup." + domain, "key": key, "token": token}


def execute(domain):
    env = os.environ
    require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REF"] == "refs/heads/main"
            and env["GITHUB_ACTOR"] == env["GITHUB_REPOSITORY_OWNER"] and env["GITHUB_RUN_ATTEMPT"] == "1"
            and re.fullmatch("[a-f0-9]{32}", env["REQUEST_ID"]),
            "Recovery requires an original owner dispatch on main with a valid request ID")
    token = env["DEPLOY_TOKEN"]
    identity = {"id": env["REQUEST_ID"], "run": env["GITHUB_RUN_ID"]}
    ticket = json.loads(enrollment(domain, token, "/restore/claim", identity))
    result = "unconfirmed"
    try:
        job = ticket["job"]
        name = job["destination"]
        require(job["id"] == identity["id"] and job["run"] == identity["run"] and job["result"] == "running"
                and re.fullmatch("[a-z][a-z0-9-]{0,62}", name)
                and json.loads((ROOT / "hosts.json").read_text())[name]["generation"] == job["generation"],
                "The claimed request, run, target host or generation differs from the recovery request")
        record = enrollment(domain, token, "/hosts")["hosts"][name]
        with TemporaryDirectory() as directory:
            host = read_host({"node": name, "generation": job["generation"]}, record, Path(directory))
            access = access_for(env["RECOVERY_VAULT_ID"], job, ticket["writer"], domain)
            deliver(host.ssh, job, access)
        result = "isolated"
    except Refused:
        result = "refused"
        raise
    finally:
        enrollment(domain, token, "/restore/finish", {**identity, "result": result})
    print("Confirmed a stopped, isolated recovery copy and removed the temporary PBS registration.")


def advice(exc):
    if not isinstance(exc, Refused):
        return "Recovery unconfirmed. Check private history and the destination before issuing a new request."
    if str(exc).startswith("Insufficient capacity"):
        return ("Nothing was created. The destination host does not have enough free CPU, memory or storage for this VM. "
                "Compare them with homelab host capacity, then make room or choose another host and request the restore again.")
    if re.search("(?i)can't connect|timed out|connection refused|no route to host", str(exc)):
        return ("Nothing was created. The destination host could not reach the backup VM. It may still be starting. "
                "Wait until homelab health shows it is ready, then request the restore again.")
    return "Nothing was created. The destination host refused this backup or VM ID. Fix the reason in the private log, then request the restore again."


if __name__ == "__main__":
    if sys.argv[1:] != ["execute"]:
        sys.exit("Use homelab backup restore to prepare a recovery copy.")
    try:
        execute(os.environ["DOMAIN"])
    except Exception as exc:
        sys.exit(report("Recover VM", exc, advice(exc)))
