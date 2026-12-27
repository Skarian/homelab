"""Read private history, prepare an inert request, or execute it on protected main."""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
from tempfile import TemporaryDirectory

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
    json.dump(restore_guest.restore(data['job'], data['access']), sys.stdout)
"""


def require(ok):
    if not ok:
        raise ValueError("Unconfirmed recovery")


def deliver(ssh, job, access):
    modules = {name: (ROOT / directory / (name + ".py")).read_text(encoding="utf-8")
               for name, directory in (("backup", "backups/vm"), ("restore_guest", "backups/vm"),
                                       ("capacity", "deploy"), ("devices", "deploy"))}
    payload = json.dumps({"modules": modules, "job": job, "access": access}).encode()
    command = "systemd-run --quiet --pipe --wait --collect python3 -IB -c " + shlex.quote(LAUNCHER)
    env = {k: os.environ[k] for k in ("PATH", "HOME", "SSH_AUTH_SOCK") if k in os.environ}
    try:
        result = subprocess.run([*ssh, command], input=payload, env=env, capture_output=True, check=True)
    except subprocess.CalledProcessError as exc:
        # Paths, request data, backup details and the provider's error stay private.
        frames = re.findall(rb'/(restore_guest|capacity|backup)\.py", line ([0-9]+)', exc.stderr or b"")
        for source, line in frames[-4:]:
            print(f"Restore stopped in {source.decode()}.py at line {line.decode()}", file=sys.stderr)
        raise
    require(json.loads(result.stdout) == {"isolated": True, "target": job["target"]})


def access_for(vault, job, writer, domain):
    source = job["source"]
    require(re.fullmatch("[a-z][a-z0-9-]{0,62}", source) and re.fullmatch("[a-z0-9]{26}", vault)
            and re.fullmatch("[a-f0-9]{32}", writer["machine"])
            and type(writer["generation"]) is int and writer["generation"] > 0)

    def existing(title, username, pattern):
        item = recovery.find(vault, title)
        require(item and re.fullmatch("[a-z0-9]{26}", item))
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
            and re.fullmatch("[a-f0-9]{32}", env["REQUEST_ID"]))
    token = env["DEPLOY_TOKEN"]
    identity = {"id": env["REQUEST_ID"], "run": env["GITHUB_RUN_ID"]}
    ticket = json.loads(enrollment(domain, token, "/restore/claim", identity))
    result = "unconfirmed"
    try:
        job = ticket["job"]
        name = job["destination"]
        require(job["id"] == identity["id"] and job["run"] == identity["run"] and job["result"] == "running"
                and re.fullmatch("[a-z][a-z0-9-]{0,62}", name)
                and json.loads((ROOT / "hosts.json").read_text())[name]["generation"] == job["generation"])
        record = enrollment(domain, token, "/hosts")["hosts"][name]
        with TemporaryDirectory() as directory:
            host = read_host({"node": name, "generation": job["generation"]}, record, Path(directory))
            access = access_for(env["RECOVERY_VAULT_ID"], job, ticket["writer"], domain)
            deliver(host.ssh, job, access)
        result = "isolated"
    finally:
        enrollment(domain, token, "/restore/finish", {**identity, "result": result})
    print("Confirmed a stopped, isolated recovery copy and removed the temporary PBS registration.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("history")
    actions.add_parser("execute")
    prepare = actions.add_parser("prepare")
    for key in ("source", "snapshot", "destination", "generation", "target", "storage"):
        prepare.add_argument(key, type=int if key in ("generation", "target") else str)
    data = vars(parser.parse_args())
    action = data.pop("action")
    domain = os.environ.get("DOMAIN") or (ROOT / "config/domain").read_text().strip()
    if action == "execute":
        execute(domain)
    elif action == "history":
        print(json.dumps(enrollment(domain, os.environ["OPERATIONS_TOKEN"], "/history"), indent=2))
    else:
        ticket = json.loads(enrollment(domain, os.environ["OPERATIONS_TOKEN"], "/request-restore", data))
        require(re.fullmatch("[0-9a-f]{32}", ticket["id"]))
        print("gh workflow run restore.yml --ref main -f request=" + ticket["id"])


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Recovery unconfirmed. Check private history and the destination before issuing a new request.")
