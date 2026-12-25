"""Wire already provisioned platform VMs to the enrolled, verified fleet."""

import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

from recovery import login


SCRIPTS = Path(__file__).resolve().parents[1] / "platform"
TOKEN = r"[a-zA-Z0-9_-]{24,128}"


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


class Machine:
    def __init__(self, config, name, guest=False):
        require(re.fullmatch("[a-z][a-z0-9-]{0,62}", name) and config.is_file(), "Missing verified connection")
        self.name = name
        self.guest = guest
        self.argv = ["ssh", "-F", str(config), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                     "-o", "ConnectTimeout=20", name]

    def run(self, command, data=None):
        # The service account stays on the runner. Pass generated values only over stdin.
        environment = {key: os.environ[key] for key in ("PATH", "HOME", "SSH_AUTH_SOCK") if key in os.environ}
        out = subprocess.run(self.argv + [command], env=environment, input=json.dumps(data).encode(),
                             check=True, timeout=360, capture_output=True)
        return out.stdout.decode().strip()

    def script(self, script, **data):
        program = (SCRIPTS / script).read_text()
        prefix = 'sudo -n env HOMELAB_CLIENT="${SSH_CONNECTION%% *}" ' if self.guest else ""
        return json.loads(self.run(prefix + "python3 -c " + shlex.quote(program), data))


def connections(work):
    records = json.loads((work / "records.json").read_text())["hosts"]
    hosts, services = {}, {}
    for line in (work / "hosts.tsv").read_text().splitlines():
        name, address, _ = line.split()
        record = records[name]
        require(address == record["address"] and name == record["name"] and
                record["state"] in ("joined", "verified"), "Unverified platform host")
        directory = work / "nodes" / name
        hosts[name] = (Machine(directory / "ssh_config", name), record["generation"])
        instances = directory / "platform/guests.tsv"
        if instances.exists():
            for row in instances.read_text().splitlines():
                role, vmid, _ = row.split()
                require(role not in services and {"management": "9101", "backup": "9102"}.get(role) == vmid,
                        "Duplicate or unexpected platform VM")
                services[role] = Machine(directory / "platform/guest-ssh-config", role, guest=True)
    return hosts, services


def pve_access(host, generation, domain, vault):
    def call(action, **data):
        return host.script("pve-access.py", node=host.name, action=action, **data)

    def issue(authid, reservation):
        reply = call("issue", authid=authid, reservation=reservation)
        require(reply["full-tokenid"] == authid, "Wrong PVE token identity")
        return reply["value"]

    call("prepare")
    manager = f"homelab-pdm@pve!g{generation}"
    tokens = {}
    for auth in (manager, f"homelab-agent@pve!g{generation}"):
        title = f"Proxmox {host.name} {auth}"
        _, tokens[auth] = login(vault, title, auth, lambda marker: issue(auth, marker), TOKEN)
    fingerprint = call("verify", tokens=tokens)["fingerprint"]
    require(re.fullmatch(r"(?:[0-9A-F]{2}:){31}[0-9A-F]{2}", fingerprint), "Invalid PVE fingerprint")
    return {"address": f"{host.name}.{domain}:8006", "fingerprint": fingerprint, "authid": manager,
            "token": tokens[manager]}


def manage(machine, hosts, domain, vault):
    require(re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", domain), "Invalid management domain")
    machine_id = machine.run("cat /etc/machine-id")
    require(re.fullmatch("[a-f0-9]{32}", machine_id), "Missing dashboard identity")
    _, password = login(vault, "Proxmox management console")

    def dashboard(action, **kwargs):
        return machine.script("dashboard.py", action=action, password=password, **kwargs)

    def issue(reservation):
        token = dashboard("issue", reservation=reservation)
        require(token["tokenid"] == "operations@pdm!agent", "Wrong dashboard token identity")
        return token["value"]

    _, agent = login(vault, f"Proxmox management reader {machine_id}", "operations@pdm!agent", issue, TOKEN)
    remotes = {}
    for name, (host, generation) in hosts.items():
        print(f"Verifying dashboard access to {name} generation {generation}", flush=True)
        remotes[name] = pve_access(host, generation, domain, vault)
    result = dashboard("configure", remotes=remotes, agent=agent)
    counts = result["counts"]
    require(counts.keys() == hosts.keys() and all(counts.values()), "Incomplete management inventory")
    print(f"Verified fresh inventory for {len(counts)} hosts. Updated {len(result['updated'])} remotes.")


def commission(work):
    hosts, services = connections(work)
    if "management" in services:
        manage(services["management"], hosts, os.environ["DOMAIN"], os.environ["RECOVERY_VAULT_ID"])
    else:
        print("No running management VM in this deployment. Run a full Deploy after starting it.")


if __name__ == "__main__":
    try:
        commission(Path(sys.argv[1]))
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        sys.exit("Platform verification failed. Check service reachability, pinned identities and vault access.")
