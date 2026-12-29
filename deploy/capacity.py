"""Check a saved Terraform plan against fresh, node-local Proxmox allocations."""

from collections import Counter
from http.client import HTTPSConnection, HTTPException
import json
import os
import re
import ssl
import subprocess
import sys
from urllib.parse import quote, urlsplit

import devices

MiB = 1024**2
GiB = 1024**3
HOST_MEMORY = 2 * GiB
PINNED_TEMPLATES = {9001, 9002, 9003}
DISK_UNITS = {"": 1, "K": 1024, "M": MiB, "G": GiB, "T": 1024 * GiB}


class PoolShortage(ValueError):
    """The background spare check could supply the missing storage."""


def require(condition, message):
    if not condition:
        raise ValueError(message)


def positive(value):
    require(type(value) is int and value > 0, "Unknown or invalid resource size")
    return value


def reader():
    url = urlsplit(os.environ["TF_VAR_pve_endpoint"])
    require(url.scheme == "https" and url.hostname and url.path in ("", "/"), "Invalid node URL")
    context = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE") or os.environ["PVE_CA_FILE"])
    headers = {"Authorization": "PVEAPIToken=" + os.environ["TF_VAR_pve_api_token"]}

    def get(path):
        conn = HTTPSConnection(url.hostname, url.port or 443, context=context, timeout=30)
        try:
            conn.request("GET", "/api2/json/" + path, headers=headers)
            response = conn.getresponse()
            if response.status != 200:
                from diagnostics import http_error
                failure = http_error("Proxmox inventory", response, ValueError)
                failure.operation = "GET " + path
                raise failure
            return json.load(response)["data"]
        finally:
            conn.close()

    get.links = lambda: devices.host_links(["ssh", "-n", "-F", os.environ["HOMELAB_SSH_CONFIG"],
                                            os.environ["HOMELAB_NODE"]])
    return get


def changes(plan):
    require(plan.get("complete", True) and not plan.get("errored"), "Incomplete Terraform plan")
    edits, mappings = [], []
    for resource in plan.get("resource_changes", []):
        change = resource["change"]
        if resource["mode"] != "managed" or not {"create", "update"}.intersection(change["actions"]):
            continue
        if resource["type"] == "proxmox_virtual_environment_vm":
            devices.known_selectors(change.get("after_unknown", {}))
            edits.append(change)
        elif resource["type"] in devices.KINDS:
            mappings.append((devices.KINDS[resource["type"]], change["after"]))
        elif resource["type"] in ("proxmox_virtual_environment_container", "proxmox_virtual_environment_download_file",
                                  "proxmox_virtual_environment_file", "proxmox_download_file"):
            raise ValueError("Cannot verify space for " + resource["type"])
    return edits, mappings


def volumes(config):
    for key, value in config.items():
        if re.fullmatch(r"(?:(?:scsi|virtio|ide|sata|mp|unused)\d+|rootfs|efidisk0|tpmstate0)", key):
            volid = value.split(",")[0].removeprefix("file=")
            if ":" in volid and "media=cdrom" not in value:
                yield key, volid


def resizes(edits):
    for edit in edits:
        if edit["actions"] == ["update"]:
            old = {d["interface"]: d["size"] for d in edit["before"]["disk"]}
            larger = [d for d in edit["after"]["disk"] if d["size"] > old[d["interface"]]]
            if larger:
                yield positive(edit["before"]["vm_id"]), edit["after"]["disk"], larger


def online_growth(get, current, edits):
    # bpg 0.91 rewrites disk options before resizing. An implicit AIO mode
    # reads like the default in Terraform but can trigger a reboot on write.
    for vmid, disks, _ in resizes(edits):
        guest = current["guests"][vmid]
        if guest["status"] == "stopped":
            continue
        live = get(f"nodes/{quote(current['node'], safe='')}/qemu/{vmid}/config?current=1")
        for disk in disks:
            port = disk["interface"]
            require(live.get(port) == guest["config"][port], f"VM {vmid} has pending changes on {port}")
            require(disk.get("aio") and f"aio={disk['aio']}" in live[port].split(","),
                    f"Stop VM {vmid} before resizing. The provider would change the I/O mode on {port}")


def verify_growth(plan, get):
    growing = list(resizes(changes(plan)[0]))
    if not growing:
        return
    root = "nodes/" + quote(plan["variables"]["node_name"]["value"], safe="") + "/"
    sizes = {}
    for vmid, _, larger in growing:
        path = f"{root}qemu/{vmid}/config"
        config, live = get(path), get(path + "?current=1")
        for disk in larger:
            store, port = disk["datastore_id"], disk["interface"]
            if store not in sizes:
                sizes[store] = {v["volid"]: v["size"] for v in
                                get(root + "storage/" + quote(store, safe="") + "/content") if v["content"] == "images"}
            volid = dict(volumes(config))[port]
            size = re.search(r",size=(\d+)([KMGT]?)(?:,|$)", config[port])
            expected = disk["size"] * GiB
            require(config[port] == live.get(port) and sizes[store].get(volid) == expected and size and
                    int(size[1]) * DISK_UNITS[size[2]] == expected,
                    f"Check VM {vmid} {port} in Proxmox before retrying. Configuration and volume must both match the plan")


def inventory(get, node, stores):
    root = "nodes/" + quote(node, safe="") + "/"
    status = get(root + "status")
    guests = {}
    for kind in ("qemu", "lxc"):
        for guest in get(root + kind):
            vmid = positive(guest["vmid"])
            prefix = f"{root}{kind}/{vmid}/"
            config = get(prefix + "config")
            require(not config.get("lock"), f"Guest {vmid} is locked")
            require(vmid not in guests, f"Duplicate guest {vmid}")
            # Pending settings and running settings can differ until a reboot.
            if not guest.get("template"):
                cpu = int(config.get("cores", 1)) * int(config.get("sockets", 1))
                guest["cpus"] = max(positive(guest["cpus"]), cpu)
                guest["maxmem"] = max(positive(guest["maxmem"]), int(config.get("memory", 0)) * MiB)
            guest["config"] = config
            guest["kind"] = kind
            guest["snapshots"] = sum(s["name"] != "current" for s in get(prefix + "snapshot"))
            guests[vmid] = guest

    definitions = {s["storage"]: s for s in get("storage")}
    available = {s["storage"]: s for s in get(root + "storage")}
    thin = get(root + "disks/lvmthin") if any(
        definitions.get(s, {}).get("type") == "lvmthin" for s in stores) else []
    disks = {}
    for name in stores:
        if name == "homelab" and (name not in available or name not in definitions):
            raise PoolShortage("Missing datastore homelab")
        require(name in available and name in definitions, f"Missing datastore {name}")
        store, definition = available[name], definitions[name]
        require(store["active"] and "images" in store["content"].split(","), f"Inactive image store {name}")
        require(not store.get("shared"), f"Cannot verify other writers on shared storage {name}")
        require(store["type"] in ("dir", "lvmthin"), f"Unknown capacity accounting for {name}")
        # PVE silently filters the content list, even on an HTTP 200 for Datastore.Audit.
        path = "/storage/" + name
        rights = get("access/permissions?path=" + quote(path, safe="/"))
        require(rights.get(path, {}).get("Datastore.Allocate"), f"Cannot verify all volumes on {name}")
        if store["type"] == "lvmthin":
            matches = [p for p in thin if (p["vg"], p["lv"]) == (definition["vgname"], definition["thinpool"])]
            require(len(matches) == 1 and matches[0]["lv_state"] == "a", f"Missing or unhealthy thin pool {name}")
            store["thin"] = matches[0]
        store["volumes"] = [v for v in get(root + "storage/" + quote(name, safe="") + "/content")
                            if v["content"] in ("images", "rootdir")]
        visible = {v["volid"] for v in store["volumes"]}
        for vmid, guest in guests.items():
            require(all(volid in visible for _, volid in volumes(guest["config"]) if volid.startswith(name + ":")),
                    f"Incomplete disk listing for guest {vmid} on {name}")
        disks[name] = store
    return {"node": node, "cpus": positive(status["cpuinfo"]["cpus"]),
            "memory": positive(status["memory"]["total"]), "guests": guests, "stores": disks}


def requests(node, edits):
    demands = Counter()
    for edit in edits:
        vm = edit["after"]
        require(vm["node_name"] == node, "Use the destination host's Terraform root")
        require(vm["disk"], "Declare the size and datastore of the VM disk")
        old = edit["before"] if edit["actions"] == ["update"] else None
        existing = {d["interface"]: d for d in old["disk"]} if old else {}
        for disk in vm["disk"]:
            name = disk["datastore_id"]
            require(name and disk["interface"], "Unresolved disk placement")
            earlier = existing.get(disk["interface"])
            size = positive(disk["size"]) * GiB
            if earlier:
                require(earlier["datastore_id"] == name, "Cannot resize across stores")
                size -= positive(earlier["size"]) * GiB
            demands[name] += max(0, size)
        for key in ("initialization", "efi_disk", "tpm_state"):
            for device in vm.get(key) or []:
                name = device["datastore_id"]
                if not old or not old.get(key):
                    require(name, f"Unresolved {key} placement")
                    demands[name] += 4 * MiB
    return demands


def free_bytes(name, store, guests):
    total = positive(store["total"])
    free = store["avail"]
    require(0 <= free <= total, f"Invalid space report for {name}")
    committed = used_files = 0
    volumes = set()
    for volume in store["volumes"]:
        size = positive(volume["size"])
        require(volume["volid"] not in volumes, f"Duplicate volume in {name}")
        volumes.add(volume["volid"])
        # Include detached and template disks. Budget a full copy for each snapshot.
        committed += size * (1 + guests.get(volume.get("vmid"), {}).get("snapshots", 0))
        if store["type"] == "dir":
            used_files += min(size, max(0, volume.get("used", 0)))
    if store["type"] == "lvmthin":
        pool = store["thin"]
        require(pool["lv_size"] == total and 0 <= pool["used"] <= total, f"Inconsistent thin pool {name}")
        require(0 <= pool["metadata_used"] * 10 < positive(pool["metadata_size"]) * 9,
                f"Thin pool {name} metadata is at or above 90%")
        free = min(free, total - pool["used"], total - committed)
    else:
        # Available bytes already exclude the physical blocks backing these files.
        free -= committed - used_files
    return free - (total + 9) // 10


def check(edits, demands, current):
    guests = current["guests"]
    active = [g for g in guests.values() if not g.get("template")]
    cpu, memory = 0, 0
    for edit in edits:
        vm = edit["after"]
        inherited = {}
        if vm.get("clone") and "create" in edit["actions"]:
            clone = vm["clone"][0]
            source = guests.get(clone["vm_id"])
            require(source and clone.get("node_name") in (None, "", current["node"]), "Missing local clone source")
            inherited = source["config"]
            interfaces = {d["interface"] for d in vm["disk"]}
            require(all(key in interfaces for key, _ in volumes(inherited)), "Declare all disks inherited by a clone")
        planned = (vm.get("cpu") or [{}])[0]
        cores = positive(planned.get("cores", int(inherited.get("cores", 1)))) * positive(
            planned.get("sockets", int(inherited.get("sockets", 1))))
        ram = positive((vm.get("memory") or [{}])[0].get("dedicated", int(inherited.get("memory", 512)))) * MiB
        if edit["actions"] == ["update"]:
            old = edit["before"]
            vmid = positive(old["vm_id"])
            guest = guests.get(vmid)
            require(guest and not guest.get("template") and guest["name"] == old["name"],
                    f"VM {vmid} changed since planning")
            cores -= guest["cpus"]
            ram -= guest["maxmem"]
            for disk in old["disk"]:
                volid = guest["config"][disk["interface"]].split(",")[0].removeprefix("file=")
                store = current["stores"][disk["datastore_id"]]
                require(any(v["volid"] == volid and v["size"] == disk["size"] * GiB for v in store["volumes"]),
                        f"VM {vmid} disk changed since planning")
        cpu += max(0, cores)
        memory += max(0, ram)

    short = []
    free_cpu = current["cpus"] - sum(g["cpus"] for g in active)
    free_memory = current["memory"] - HOST_MEMORY - sum(g["maxmem"] for g in active)
    if cpu and cpu > free_cpu:
        short.append(f"{cpu - free_cpu} vCPU(s)")
    if memory and memory > free_memory:
        short.append(f"{memory - free_memory} bytes of RAM")
    for name, size in sorted(demands.items()):
        if not size:
            continue
        free = free_bytes(name, current["stores"][name], guests)
        if size > free:
            short.append(f"{size - free} bytes on {name}")
    if short:
        message = "Insufficient capacity. Short by " + ", ".join(short)
        if len(short) == 1 and short[0].endswith(" bytes on homelab"):
            raise PoolShortage(message)
        raise ValueError(message)


def assess(changeset, node, get, preparing=False):
    edits, mappings = changeset
    if not edits and not mappings:
        return
    demands = requests(node, edits)
    for name in demands:
        require(re.fullmatch(r"[a-zA-Z][a-zA-Z0-9._-]*", name), "Invalid storage ID")
    # The pinned cloud disks fit in 4 GiB. Include their cloud-init drives too.
    # Preparation boots one temporary guest at a time, before any new workloads.
    sources = {c["vm_id"] for e in edits if "create" in e["actions"] for c in e["after"].get("clone") or []}
    templates = sources & PINNED_TEMPLATES if preparing else set()
    if templates:
        storage = os.environ.get("PVE_VM_STORAGE") or "local-lvm"
        demands[storage] += 0
    current = inventory(get, node, demands)
    online_growth(get, current, edits)
    devices.validate(node, get, current["guests"], edits, mappings)
    for vmid in templates - current["guests"].keys():
        demands[storage] += 4 * GiB + 4 * MiB
        check([{"actions": ["create"], "after": {"memory": [{"dedicated": 2048}]}}], {}, current)
        current["guests"][vmid] = {"template": True, "config": {"memory": 2048, "scsi0": storage + ":image"}}
    check(edits, demands, current)


def validate(plan, get, preparing=False):
    changeset = changes(plan)
    if any(changeset):
        assess(changeset, plan["variables"]["node_name"]["value"], get, preparing)


def admit(plan, get, preparing):
    # Most VMs never wait. When the new space is essential, allow a short
    # scan to finish and remeasure everything. Larger scans survive the job.
    try:
        validate(plan, get, preparing)
    except PoolShortage as exc:
        print("Checking whether the host is still provisioning homelab storage", file=sys.stderr)
        try:
            subprocess.run(["ssh", "-n", "-F", os.environ["HOMELAB_SSH_CONFIG"], os.environ["HOMELAB_NODE"],
                            "set -e; while :; do s=$(systemctl show -p ActiveState --value homelab-storage.service); "
                            'case "$s" in activating) sleep 3;; inactive|active) break;; *) exit 1;; esac; done'],
                           check=True, timeout=180)
        except (subprocess.TimeoutExpired, subprocess.CalledProcessError) as error:
            raise ValueError(f"{exc}. Check homelab-storage.service and retry when ready") from error
        validate(plan, get, preparing)


if __name__ == "__main__":
    after = "--verify-growth" in sys.argv[2:]
    try:
        with open(sys.argv[1], encoding="utf-8") as file:
            plan = json.load(file)
        if after:
            verify_growth(plan, reader())
        else:
            admit(plan, reader(), preparing="--prepare" in sys.argv[2:])
    except Exception as exc:
        from diagnostics import report
        action = "Disk growth unconfirmed after apply" if after else "Capacity check refused the plan"
        if not os.environ.get("HOMELAB_REPORT_ERRORS"):
            sys.exit(f"{action}. {exc}")
        sys.exit(report(action, exc, "Review the measured allocation and saved plan before retrying."))
