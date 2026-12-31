"""Read an offline proposal as data. Only the default branch runs with lab access."""

from ipaddress import ip_address, ip_network
import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import sys
import tempfile
from urllib.parse import parse_qs, urlsplit
import zipfile

from capacity import PINNED_TEMPLATES, assess as check_resources, changes, positive, requests, require
from devices import host_links


def proposal(path, base, head):
    with zipfile.ZipFile(path) as archive:
        require(archive.namelist() == ["proposal.json"], "Unexpected proposal archive")
        with archive.open("proposal.json") as entry:
            data = entry.read(1024 * 1024 + 1)
        require(len(data) <= 1024 * 1024, "Oversized proposal")
        document = json.loads(data)
    require((document["base"], document["head"]) == (base, head), "Refresh the PR against current main")
    hosts = document["hosts"]
    require(isinstance(hosts, list) and len({h["node"] for h in hosts}) == len(hosts), "Duplicate host")
    for host in hosts:
        require(re.fullmatch(r"[a-z][a-z0-9-]{0,61}[a-z0-9]|[a-z]", host["node"]), "Invalid host")
        positive(host["generation"])
        require(isinstance(host["resources"], list), "Invalid resources")
    return hosts


def addresses(state):
    result = {}
    for resource in state["resources"]:
        if resource["mode"] != "managed" or resource["type"] != "proxmox_virtual_environment_vm":
            continue
        for instance in resource["instances"]:
            address = resource["type"] + "." + resource["name"]
            if resource.get("module"):
                address = resource["module"] + "." + address
            if "index_key" in instance:
                address += "[" + json.dumps(instance["index_key"], ensure_ascii=False) + "]"
            require(not instance.get("deposed") and instance.get("status") != "tainted"
                    and address not in result, "Unsettled VM state")
            result[address] = instance["attributes"]
    return result


def edits_for(host, state):
    # An offline plan sees creates only. Count a resize once, and never credit a deletion.
    current = addresses(state)
    resources = []
    for item in host["resources"]:
        after = item["after"]
        old = current.get(item["address"])
        if old is not None:
            require(old["node_name"] == host["node"] and
                    after.get("vm_id") in (None, old["vm_id"]), "Existing VM identity differs")
            require([c["vm_id"] for c in after.get("clone") or []] ==
                    [c["vm_id"] for c in old.get("clone") or []], "Clone source changed")
            disks = {disk["interface"]: disk for disk in after["disk"]}
            require(len(disks) == len(old["disk"]) and all(
                d["interface"] in disks and disks[d["interface"]]["size"] >= d["size"] and
                disks[d["interface"]]["datastore_id"] == d["datastore_id"] for d in old["disk"]),
                "Only disk growth is supported in place")
        resources.append({"mode": "managed", "type": item["type"], "change": {
            "actions": ["update" if old else "create"], "before": old, "after": after}})
    return changes({"resource_changes": resources})


def read_host(host, record, work):
    name = host["node"]
    require(record["name"] == name and record["generation"] == host["generation"] and
            record["state"] == "verified", "Capacity requires the verified generation")
    address = str(ip_address(record["address"]))
    require(ip_address(address) in ip_network("100.64.0.0/10"), "Expected an enrolled Tailscale address")
    known = work / "known_hosts"
    known.write_text("".join(address + " " + " ".join(k.split()[:2]) + "\n"
                             for k in record["host_keys"].splitlines() if k.strip()))
    ssh = ["ssh", "-T", "-oConnectTimeout=20", "-oConnectionAttempts=4", "-F", "/dev/null", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
           "-oUserKnownHostsFile=" + str(known), "-oControlMaster=auto", "-oControlPersist=30",
           "-oControlPath=" + str(work / "socket"), "root@" + address]

    def get(path):
        parsed = urlsplit(path)
        command = ["pvesh", "get", "/" + parsed.path, "--output-format", "json"]
        for key, values in parse_qs(parsed.query, keep_blank_values=True).items():
            require(key in {"path", "pci-class-blacklist", "current", "check-node"}, "Invalid query")
            command.extend(["--" + key, values[0]])
        return json.loads(subprocess.check_output([*ssh, shlex.join(command)], stdin=subprocess.DEVNULL, timeout=60))

    require(subprocess.check_output([*ssh, "hostname -s"], stdin=subprocess.DEVNULL, timeout=30, text=True).strip() == name, "Wrong host")
    get.ssh = ssh
    get.links = lambda: host_links(ssh)
    return get


def assess(host, state, get):
    check_resources(edits_for(host, state), host["node"], get, preparing=True)


def first_guest(host):
    """Check the part of a new node's first clone we can know before USB boot."""
    node = host["node"]
    edits, mappings = edits_for(host, {"resources": []})
    require(len(host["resources"]) == len(edits) == 1 and not mappings,
            "Stage one ordinary guest with a new enrollment")
    vm = edits[0]["after"]
    require(vm.get("vm_id") not in PINNED_TEMPLATES | {9101, 9102} and
            vm.get("name") not in ("management", "backup") and len(vm.get("clone") or []) == 1 and
            vm["clone"][0]["vm_id"] in PINNED_TEMPLATES and vm["clone"][0].get("node_name") in (None, "", node),
            "Use a pinned local workload image before enrollment")
    require(set(requests(node, edits)) == {"local-lvm"} and not vm.get("usb") and not vm.get("hostpci") and
            all(link.get("bridge") == "vmbr0" for link in vm.get("network_device") or []),
            "Check additional drives, bridges and passthrough after enrollment")
    for cpu in vm.get("cpu") or []:
        positive(cpu["cores"])
        positive(cpu["sockets"])
    for ram in vm.get("memory") or []:
        positive(ram["dedicated"])


def pending_enrollment(host, declared, ledger):
    name = host["node"]
    if name in ledger:
        return False
    # A missing or offline existing host must never turn into a deferred pass.
    require(isinstance(declared, dict) and isinstance(ledger, dict) and name not in declared and
            host["generation"] == 1, "Missing enrollment record for a known host")
    first_guest(host)
    listing = json.loads(subprocess.check_output([
        "aws", "s3api", "list-objects-v2", "--bucket", "homelab-state", "--prefix", f"production/{name}/",
        "--max-keys", "1", "--no-paginate", "--output", "json"], timeout=30))
    require(listing["KeyCount"] == 0 and listing["IsTruncated"] is False and not listing.get("Contents"),
            "Existing host state requires live measurements")
    return True


def main(archive, records):
    hosts = proposal(archive, os.environ["GITHUB_SHA"], os.environ["PR_HEAD"])
    if records == "--check":
        print("needed=" + ("true" if any(h["resources"] for h in hosts) else "false"))
        return
    ledger = json.loads(Path(records).read_text())["hosts"]
    # This file belongs to trusted main. Only the bounded proposal comes from the PR.
    declared = json.loads((Path(__file__).resolve().parents[1] / "hosts.json").read_text())
    deferred = False
    for host in hosts:
        if not host["resources"]:
            continue
        name = host["node"]
        if pending_enrollment(host, declared, ledger):
            require(not deferred, "Enroll only one new host at a time")
            deferred = True
            continue
        with tempfile.TemporaryDirectory() as directory:
            work = Path(directory)
            get = read_host(host, ledger[name], work)
            subprocess.run(["aws", "s3api", "get-object", "--bucket", "homelab-state",
                            "--key", f"production/{name}/terraform.tfstate", str(work / "state")],
                           check=True, stdout=subprocess.DEVNULL)
            state = json.loads((work / "state").read_text())
            assess(host, state, get)
    if deferred:
        print("deferred=true")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except Exception as exc:
        from diagnostics import describe, label
        if os.environ.get("HOMELAB_PRIVATE_CAPACITY") == "true" and sys.argv[-1] != "--check":
            sys.exit(describe(exc))  # Captured only in the private capacity object.
        if sys.argv[-1] == "--check" and type(exc) is ValueError:
            sys.exit(f"Invalid proposal. {exc}")  # Only fixed text from require().
        sys.exit("Invalid proposal or unavailable measurements (" + label(exc) + ")")
