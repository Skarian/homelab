"""Clear a VM whose creation was interrupted, so that a plain Deploy can create it again.

Terraform marks a half-made VM as tainted and can only replace it, which Deploy
refuses because a replacement could delete data. If the network drops earlier,
Terraform does not know the VM at all and would create a second one beside it.
A VM that has never started holds no data.
"""
import json
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
import sys

from diagnostics import remote, report

VM = "proxmox_virtual_environment_vm"
# Everything Terraform does to a new VM before its first start.
SETUP = {"qmcreate", "qmclone", "qmconfig", "resize", "qmmove", "imgcopy", "download", "qmtemplate"}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def request(plan):
    """List the tainted VMs, and the names of new VMs that may already exist."""
    node, known, tainted = plan["variables"]["node_name"]["value"], [], []

    def visit(module):
        for resource in module.get("resources", []):
            if resource["type"] == VM and resource["mode"] == "managed":
                values = resource["values"]
                known.append(values["vm_id"])
                if resource.get("tainted"):
                    require(values["node_name"] == node, "An unfinished VM belongs to another host")
                    tainted.append({"vmid": values["vm_id"], "name": values["name"]})
        for child in module.get("child_modules", []):
            visit(child)

    visit(plan.get("prior_state", {}).get("values", {}).get("root_module", {}))
    new = [change["change"]["after"]["name"] for change in plan.get("resource_changes", [])
           if change["type"] == VM and change["mode"] == "managed" and change["change"]["actions"] == ["create"]]
    return {"node": node, "known": known, "tainted": tainted, "new": [name for name in new if name]}


def get(path, *args):
    return json.loads(subprocess.check_output(["pvesh", "get", path, *args, "--output-format", "json"],
                                              stderr=subprocess.PIPE, timeout=120))


def cloned(node, vmid, since):
    """Proxmox files a clone under its template. Only the log names the new VM."""
    tasks = get(f"/nodes/{node}/tasks", "--typefilter", "qmclone", "--source", "all", "--limit", "500")
    for task in tasks:
        if task["starttime"] > since and ":terraform@pve!" in task["upid"]:
            log = get(f"/nodes/{node}/tasks/{task['upid']}/log", "--limit", "1000")
            if any(re.search(rf"\bvm-{vmid}-(?:disk-\d|cloudinit)", line.get("t") or "") for line in log):
                return True
    return False


def clear(node, vmid, name, tracked):
    """Delete the VM only with positive proof that it never started."""
    path = f"/nodes/{node}/qemu/{vmid}"
    config = get(path + "/config")
    help = (f"VM {vmid} ({name}) " + ("was not finished by Terraform. " if tracked else
            "already uses the name of a VM that Terraform wants to create. ") +
            "Check it in Proxmox. If you do not need its disks, delete it there and deploy again.")
    require(config.get("lock") != "clone", f"Proxmox is still copying VM {vmid} ({name}). Deploy again when it is done.")
    require(config.get("name") == name and not config.get("lock") and not config.get("template")
            and not config.get("protection"), "It has another name, a lock or protection. " + help)
    require(get(path + "/status/current")["status"] == "stopped", "It is running. " + help)
    require(all(row["name"] == "current" for row in get(path + "/snapshot")), "It has snapshots. " + help)
    tasks = get(f"/nodes/{node}/tasks", "--vmid", str(vmid), "--source", "all", "--limit", "1000")
    # An older VM may have used the same ID.
    deleted = max((task["starttime"] for task in tasks if task["type"] == "qmdestroy"), default=0)
    kinds = {task["type"] for task in tasks if task["starttime"] > deleted}
    require(len(tasks) < 1000 and kinds <= SETUP,
            f"Its history does not prove that it never started ({', '.join(sorted(kinds))}). " + help)
    # A VM that Terraform tracks is its own. For any other, find its clone task.
    require((tracked and kinds) or cloned(node, vmid, deleted), "Terraform did not clone it. " + help)
    subprocess.run(["qm", "destroy", str(vmid), "--purge", "1"], check=True, timeout=600,
                   stdout=sys.stderr, stderr=subprocess.PIPE)
    return vmid


def on_host(wanted):
    node = socket.gethostname().split(".")[0]
    require(wanted["node"] == node, "Wrong host")
    live = {row["vmid"]: row for row in get(f"/nodes/{node}/qemu")}
    cleared = [clear(node, vm["vmid"], vm["name"], True) for vm in wanted["tainted"] if vm["vmid"] in live]
    for vmid, row in live.items():
        if row.get("name") in wanted["new"] and vmid not in wanted["known"]:
            cleared.append(clear(node, vmid, row["name"], False))
    return cleared


def main(path, marker):
    wanted = request(json.loads(Path(path).read_text(encoding="utf-8")))
    if not wanted["tainted"] and not wanted["new"]:
        return
    program = Path(__file__).read_text(encoding="utf-8").replace("from diagnostics import remote, report\n", "")
    result = subprocess.run(["ssh", "-F", os.environ["HOMELAB_SSH_CONFIG"], "-oBatchMode=yes", "-oServerAliveInterval=30",
                             os.environ["HOMELAB_NODE"], "python3 -IB -c " + shlex.quote(remote(program)) + " --host"],
                            input=json.dumps(wanted).encode(), capture_output=True, check=True)
    cleared = json.loads(result.stdout)
    for vmid in cleared:
        print(f"VM {vmid} was left unfinished by an earlier Deploy and never started. Deleted it to create it again.",
              flush=True)
    if cleared:
        Path(marker).touch()


if __name__ == "__main__":
    if sys.argv[1:] == ["--host"]:
        print(json.dumps(on_host(json.load(sys.stdin))))
    else:
        try:
            main(*sys.argv[1:])
        except Exception as exc:
            sys.exit(report("Clear an unfinished VM", exc,
                            "Deploy stopped and kept that VM. The private log names it and says what to do."))
