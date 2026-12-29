"""Apply a validated plan only after all removed workloads have recoverable final points."""
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys

from diagnostics import remote, report
from enrollment import enrollment


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def targets(plan, node):
    selected = []
    for resource in plan["resource_changes"]:
        if resource["type"] != "proxmox_virtual_environment_vm" or resource["mode"] != "managed":
            continue
        change = resource["change"]
        if "delete" not in change["actions"]:
            continue
        vm = change["before"]
        require(change["actions"] == ["delete"] and vm["node_name"] == node and
                type(vm["vm_id"]) is int and vm["name"] and not vm.get("template") and not vm.get("protection"),
                "Refusing a replacement, protected VM, template or deletion on the wrong host")
        selected.append({"node": node, "vmid": vm["vm_id"], "name": vm["name"]})
    require(selected and len({vm["vmid"] for vm in selected}) == len(selected),
            "Expected at least one VM and unique VM IDs for retirement")
    return selected


def capture(vm):
    # Use this revision even when the installed timer predates retirement.
    command = (Path(__file__).resolve().parents[1] / "backups/vm/backup.py").read_text()
    ssh = ["ssh", "-F", os.environ["HOMELAB_SSH_CONFIG"], "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
           "-oConnectTimeout=20", "-oServerAliveInterval=30", vm["node"]]
    result = subprocess.run([*ssh, "python3 -IB -c " + shlex.quote(remote(command)) + " --retire"],
                            input=json.dumps(vm).encode(), capture_output=True, check=True)
    point = json.loads(result.stdout)["snapshot"]
    require(re.fullmatch(rf"vm/{vm['vmid']}/\d{{4}}-\d\d-\d\dT\d\d:\d\d:\d\dZ", point),
            "Final backup did not return a timestamped snapshot of the requested VM")
    return point


def apply(path):
    env = os.environ
    require(env["LAB_VM_BACKUP"] == "true" and env["GITHUB_REF"] == "refs/heads/main" and not env.get("TEST_HOST"),
            "Retirement requires VM backups on production main")
    node = env["HOMELAB_NODE"]
    requests = targets(json.loads(Path(str(path) + ".json").read_text()), node)
    domain, token = env["DOMAIN"], env["DEPLOY_TOKEN"]
    generation = int(env["HOMELAB_GENERATION"])
    record = enrollment(domain, token, "/hosts")["hosts"][node]
    require(record["state"] == "verified" and record["name"] == node and record["generation"] == generation
            and record["backup"]["kind"] == "vm" and record["backup"].get("writerReady") is True,
            "Retirement requires a verified generation with a working VM backup writer")
    fields = {"generation": generation, "commit": env["GITHUB_SHA"], "run": env["GITHUB_RUN_ID"]}

    def record_point(point, result):
        enrollment(domain, token, "/retire/" + node, {**fields, "snapshot": point, "result": result})

    points = []
    for vm in requests:
        point = capture(vm)
        record_point(point, "prepared")
        points.append(point)
    print(f"Recorded {len(points)} encrypted final backup(s). Applying the saved plan.", flush=True)
    result = "unconfirmed"
    try:
        subprocess.run(["terraform", "apply", "-input=false", "-no-color", str(path)], check=True)
        result = "deleted"
    finally:
        for point in points:
            record_point(point, result)


if __name__ == "__main__":
    try:
        apply(Path(sys.argv[1]))
    except Exception as exc:
        sys.exit(report("Retire workloads", exc, "Inspect private backup history and VM power before retrying."))
