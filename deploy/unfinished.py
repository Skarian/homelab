"""Clear a VM whose creation was interrupted, so that a plain Deploy can create it again.

Terraform marks such a VM as tainted and can only replace it. Every replacement
is refused, because it could delete data. A VM that has never started holds none.
"""
import json
import os
import shlex
import socket
import subprocess
import sys

from diagnostics import remote, report

# Everything Terraform does to a new VM before its first start.
SETUP = {"qmcreate", "qmclone", "qmconfig", "resize", "qmmove", "imgcopy", "download", "qmtemplate"}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def tainted(state):
    found = []

    def visit(module):
        for resource in module.get("resources", []):
            if resource.get("tainted") and resource["type"] == "proxmox_virtual_environment_vm":
                values = resource["values"]
                found.append({"vmid": values["vm_id"], "name": values["name"], "node": values["node_name"]})
        for child in module.get("child_modules", []):
            visit(child)

    visit(state.get("values", {}).get("root_module", {}))
    return found


def get(path, *args):
    return json.loads(subprocess.check_output(["pvesh", "get", path, *args, "--output-format", "json"],
                                              stderr=subprocess.PIPE, timeout=120))


def clear(vm):
    """Run on the host. Delete the VM only with positive proof that it never started."""
    vmid, node = vm["vmid"], socket.gethostname().split(".")[0]
    require(vm["node"] == node and type(vmid) is int and vmid >= 100, "Wrong host or VM ID")
    base = f"/nodes/{node}/qemu"
    if all(row["vmid"] != vmid for row in get(base)):
        return "missing"
    path = f"{base}/{vmid}"
    config = get(path + "/config")
    help = (f"Terraform did not finish creating VM {vmid} ({vm['name']}). Check it in Proxmox. "
            "If you do not need its disks, delete it there and deploy again.")
    require(config.get("name") == vm["name"] and not config.get("lock") and not config.get("template")
            and not config.get("protection"), "It has another name, a lock or protection. " + help)
    require(get(path + "/status/current")["status"] == "stopped", "It is running. " + help)
    require(all(row["name"] == "current" for row in get(path + "/snapshot")), "It has snapshots. " + help)
    tasks = get(f"/nodes/{node}/tasks", "--vmid", str(vmid), "--source", "all", "--limit", "1000")
    # An older VM may have used the same ID.
    deleted = max((task["starttime"] for task in tasks if task["type"] == "qmdestroy"), default=0)
    kinds = {task["type"] for task in tasks if task["starttime"] > deleted}
    require(len(tasks) < 1000 and kinds and kinds <= SETUP,
            f"Its history does not prove that it never started ({', '.join(sorted(kinds)) or 'no tasks'}). " + help)
    subprocess.run(["qm", "destroy", str(vmid), "--purge", "1"], check=True, timeout=600,
                   stdout=sys.stderr, stderr=subprocess.PIPE)
    return "cleared"


def main(path):
    with open(path, encoding="utf-8") as file:
        machines = tainted(json.load(file))
    if not machines:
        return
    with open(__file__, encoding="utf-8") as file:
        program = file.read().replace("from diagnostics import remote, report\n", "")
    node = os.environ["HOMELAB_NODE"]
    ssh = ["ssh", "-F", os.environ["HOMELAB_SSH_CONFIG"], "-oBatchMode=yes", "-oServerAliveInterval=30", node]
    for vm in machines:
        require(vm["node"] == node, "An unfinished VM belongs to another host")
        result = subprocess.run([*ssh, "python3 -IB -c " + shlex.quote(remote(program)) + " --clear"],
                                input=json.dumps(vm).encode(), capture_output=True, check=True)
        outcome = json.loads(result.stdout)
        print(f"VM {vm['vmid']} was never finished or started. " + (
            "Deleted it. This Deploy creates it again." if outcome == "cleared" else "It is already gone."), flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["--clear"]:
        print(json.dumps(clear(json.load(sys.stdin))))
    else:
        try:
            main(sys.argv[1])
        except Exception as exc:
            sys.exit(report("Clear an unfinished VM", exc, "Nothing was deleted. The private log names the VM and the reason."))
