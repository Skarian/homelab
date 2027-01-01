"""Wire already provisioned platform VMs to the enrolled, verified fleet."""

import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

from recovery import find, login, previous
from enrollment import enrollment
from diagnostics import protect, remote, report


SCRIPTS = Path(__file__).resolve().parents[1] / "platform"
TOKEN = r"[a-zA-Z0-9_-]{24,128}"
READER = "homelab-agent@pve"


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
        protect(data)
        if isinstance(data, dict):
            for key in ("clients", "previous"):
                for value in (data[key].values() if isinstance(data.get(key), dict) else []):
                    protect(value)
        out = subprocess.run(self.argv + [command], env=environment, input=json.dumps(data).encode(),
                             check=True, timeout=360, capture_output=True)
        return out.stdout.decode().strip()

    def script(self, script, **data):
        try:
            return self.python((SCRIPTS / script).read_text(), data)
        except (subprocess.SubprocessError, ValueError, OSError) as exc:
            # Remote errors may contain credentials. Identify the stage and
            # source locations without printing the command, input or traceback.
            frames = re.findall(rb'^  File "<string>", line ([0-9]{1,5}), in ', getattr(exc, "stderr", None) or b"", re.M)
            lines = ", ".join(n.decode() for n in frames[-4:])
            stage = f"{script} ({data.get('action', 'setup')})"
            exc.operation = stage + " on " + self.name
            print(f"{stage} failed" + (f" at lines {lines}" if lines else ""), file=sys.stderr)
            raise

    def python(self, program, data):
        prefix = 'sudo -n env PYTHONPATH=/usr/local/sbin HOMELAB_CLIENT="${SSH_CONNECTION%% *}" ' if self.guest else ""
        return protect(json.loads(self.run(prefix + "python3 -BP -c " + shlex.quote(remote(program)), data)))


def connections(work):
    records = json.loads((work / "records.json").read_text())["hosts"]
    hosts, services = {}, {}
    for line in (work / "hosts.tsv").read_text().splitlines():
        name, address = line.split()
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


def pve_tokens(host, generation, vault, users):
    def call(action, **data):
        return host.script("pve-access.py", node=host.name, action=action, users=users, **data)

    def issue(authid, reservation):
        reply = call("issue", authid=authid, reservation=reservation)
        require(reply["full-tokenid"] == authid, "Wrong PVE token identity")
        return reply["value"]

    call("prepare")
    tokens = {}
    for auth in (f"{user}!g{generation}" for user in users):
        title = f"Proxmox {host.name} {auth}"
        _, tokens[auth] = login(vault, title, auth, lambda marker: issue(auth, marker), TOKEN)
    fingerprint = call("verify", tokens=tokens)["fingerprint"]
    require(re.fullmatch(r"(?:[0-9A-F]{2}:){31}[0-9A-F]{2}", fingerprint), "Invalid PVE fingerprint")
    return tokens, fingerprint


def readers(work):
    """Give every deployed host its read-only login. Needs no platform VM."""
    hosts, _ = connections(work)
    for name, (host, generation) in hosts.items():
        print(f"Verifying read-only access to {name} generation {generation}", flush=True)
        pve_tokens(host, generation, os.environ["RECOVERY_VAULT_ID"], [READER])


def pve_access(host, generation, domain, vault):
    tokens, fingerprint = pve_tokens(host, generation, vault, ["homelab-pdm@pve", READER])
    manager = f"homelab-pdm@pve!g{generation}"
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
    result = dashboard("configure", remotes=remotes, agent=agent, refresh=bool(os.environ.get("PLATFORM_ROTATION")))
    counts = result["counts"]
    require(counts.keys() == hosts.keys() and all(counts.values()), "Incomplete management inventory")
    print(f"Verified fresh inventory for {len(counts)} hosts. Updated {len(result['updated'])} remotes.")


def backup_writer(gateway, vault, machine_id, name, generation):
    # Keep the PBS group owner stable. Only its secret changes on reinstall.
    authid = "root@pam!" + name
    require(type(generation) is int and generation > 0, "Invalid backup generation")

    def title(number):
        return f"Proxmox backup writer {name} {machine_id} g{number}"

    def issue(reservation):
        current = gateway("inspect", node=name)["marker"]
        if current is not None and current != f"{reservation}:g{generation}":
            prior = re.fullmatch(r"homelab-([a-z0-9]{26}):g([1-9][0-9]*)", current)
            require(prior and int(prior[2]) < generation and find(vault, title(prior[2])) == prior[1],
                    "Cannot verify the previous writer generation")
        created = gateway("issue", reservation=reservation, node=name, generation=generation, previous=current)
        require(created["tokenid"] == authid, "Unexpected PBS writer")
        return created["value"]

    item, token = login(vault, title(generation), authid, issue, TOKEN)
    grant = gateway("grant", node=name, generation=generation, reservation="homelab-" + item)
    require(grant["namespace"] == name, "Unexpected namespace")
    return token, grant


def backups(work, machine, hosts, domain, vault, *, fingerprint=None):
    """Keep the Drive grant inside PBS and give each node its own writer and recovery key."""
    require(re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", domain), "Invalid backup domain")
    machine_id = machine.run("cat /etc/machine-id")
    require(re.fullmatch("[a-f0-9]{32}", machine_id), "Missing PBS identity")
    store_id, password = login(vault, "Proxmox backup console")

    def gateway(action, **fields):
        return machine.script("gateway.py", password=password, action=action, **fields)

    ready = gateway("prepare", store_id=store_id, drive=os.environ["RCLONE_DRIVE_CONFIG"],
                    renew=bool(os.environ.get("DRIVE_ROTATION")),
                    mode=os.environ.get("BACKUP_SETUP") or "verify")
    require(ready["ready"], "Backup storage unavailable")
    for name, (host, generation) in hosts.items():
        print(f"Verifying encrypted backup access on {name}", flush=True)
        token, grant = backup_writer(gateway, vault, machine_id, name, generation)

        def create_key(_):
            require(grant["empty"], "Recover the encryption key before using an existing namespace")
            return host.script("attach.py", action="key", node=name)["key"]

        _, key = login(vault, "Proxmox backup key " + name, name, create_key, r"[a-zA-Z0-9+/]{80,4096}={0,2}")
        config = host.script("attach.py", action="attach", node=name, token=token, key=key,
                             server="127.0.0.1" if fingerprint else "backup." + domain, fingerprint=fingerprint)
        directory = work / "nodes" / name
        placement = json.loads((directory / "platform.json").read_text())
        require(config["namespace"] == name and set(placement.values()) <= {9101, 9102}, "Unexpected placement")
        config["platform"] = list(placement.values())
        if not fingerprint:
            config["first_pass"] = True
            enrollment(domain, os.environ["DEPLOY_TOKEN"], "/writer/" + name,
                       {"machine": machine_id, "generation": generation})
            secret = f"{os.environ['DEPLOY_TOKEN']}:vm-backup:{name}:{generation}"
            config["report"] = {"url": f"https://enroll.{domain}/backup/{name}",
                                "token": hashlib.sha256(secret.encode()).hexdigest()}
        config_file = directory / f"vm-backup-{name}.json"
        env = {key: os.environ[key] for key in ("PATH", "HOME", "SSH_AUTH_SOCK") if key in os.environ}
        env.update(ANSIBLE_CONFIG=str(SCRIPTS.parent / "proxmox/ansible.cfg"),
                   ANSIBLE_SSH_ARGS="-o ConnectTimeout=60 -F " + str(directory / "ssh_config"), HOMELAB_WORKDIR=str(directory))
        with config_file.open("x") as output:
            json.dump(config, output)
        try:
            subprocess.run(["ansible-playbook", "-i", directory / "inventory.ini",
                            SCRIPTS.parent / "backups/vm/configure.yml"], env=env, timeout=600, check=True)
        finally:
            config_file.unlink()


def commission(work):
    hosts, services = connections(work)
    domain = os.environ["DOMAIN"]
    vault = os.environ["RECOVERY_VAULT_ID"]
    if os.environ.get("CREDENTIAL_ROTATION"):
        placed = {role for name in hosts for role in
                  json.loads((work / "nodes" / name / "platform.json").read_text())}
        require(services and placed == services.keys(), "Start the placed platform VMs before rotating their credentials")
        require(os.environ.get("LAB_PLATFORM") != "true" or "management" in services, "Missing management VM")
        if os.environ.get("LAB_VM_BACKUP") == "true":
            for host, _ in hosts.values():
                host.run("flock -n /run/homelab-vm-backup.lock true")
    if os.environ.get("PLATFORM_ROTATION"):
        rotate_consoles(services, vault)
    if os.environ.get("LAB_DASHBOARDS") == "true":
        from dashboards import connect
        require(re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", domain), "Unexpected domain")
        for role, machine in services.items():
            connect(machine, role, domain, vault)
    if os.environ.get("LAB_VM_BACKUP") == "true":
        require("backup" in services, "No running backup VM. Check placement and run a full Deploy.")
        backups(work, services["backup"], hosts, domain, vault)
    if os.environ.get("LAB_PLATFORM") == "true" and "management" in services:
        manage(services["management"], hosts, domain, vault)
    elif os.environ.get("LAB_PLATFORM") == "true":
        print("No running management VM in this deployment. Run a full Deploy after starting it.")
    if os.environ.get("LAB_SSO") == "true":
        from dashboards import single_sign_on
        require(os.environ.get("LAB_DASHBOARDS") == "true", "Private endpoints required")
        single_sign_on(services, domain, vault)


def rotate_consoles(services, vault):
    for role, machine in services.items():
        title = f"Proxmox {role} console"
        _, password = login(vault, title)
        old = previous(title)
        if old:
            result = machine.script("dashboard.py", action="rotate", role=role, previous=old, password=password)
            require(result == {"verified": role}, "Could not verify dashboard login")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        if sys.argv[1] == "--readers":
            readers(Path(sys.argv[2]))
        else:
            commission(Path(sys.argv[1]))
    except Exception as exc:
        sys.exit(report("Commission platform", exc, "Check service reachability, pinned identities and vault access."))
