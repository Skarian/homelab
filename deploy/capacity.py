"""Check a saved Terraform plan against fresh, node-local Proxmox allocations."""

from collections import Counter
from http.client import HTTPSConnection, HTTPException
import json
import os
import ssl
import sys
from urllib.parse import quote, urlsplit

MiB = 1024**2
GiB = 1024**3
HOST_MEMORY = 2 * GiB


def require(condition, message):
    if not condition:
        raise ValueError(message)


def positive(value):
    require(type(value) is int and value > 0, "Unknown or invalid resource size")
    return value


def reader():
    url = urlsplit(os.environ["TF_VAR_pve_endpoint"])
    require(url.scheme == "https" and url.hostname and url.path in ("", "/"), "Invalid node URL")
    context = ssl.create_default_context(cafile=os.environ["PVE_CA_FILE"])
    headers = {"Authorization": "PVEAPIToken=" + os.environ["TF_VAR_pve_api_token"]}

    def get(path):
        conn = HTTPSConnection(url.hostname, url.port or 443, context=context)
        try:
            conn.request("GET", "/api2/json/" + path, headers=headers)
            response = conn.getresponse()
            require(response.status == 200, f"Proxmox inventory returned HTTP {response.status} at {path}")
            return json.load(response)["data"]
        finally:
            conn.close()

    return get


def changes(plan):
    require(plan.get("complete", True) and not plan.get("errored"), "Incomplete Terraform plan")
    return [r["change"] for r in plan.get("resource_changes", [])
            if r["type"] == "proxmox_virtual_environment_vm" and r["mode"] == "managed"
            and any(a in ("create", "update") for a in r["change"]["actions"])]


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
            guest["snapshots"] = sum(s["name"] != "current" for s in get(prefix + "snapshot"))
            guests[vmid] = guest

    definitions = {s["storage"]: s for s in get("storage")}
    available = {s["storage"]: s for s in get(root + "storage")}
    thin = get(root + "disks/lvmthin") if any(
        definitions.get(s, {}).get("type") == "lvmthin" for s in stores) else []
    disks = {}
    for name in stores:
        require(name in available and name in definitions, f"Missing datastore {name}")
        store, definition = available[name], definitions[name]
        require(store["active"] and "images" in store["content"].split(","), f"Inactive image store {name}")
        require(not store.get("shared"), f"Cannot verify other writers on shared storage {name}")
        require(store["type"] in ("dir", "lvmthin"), f"Unknown capacity accounting for {name}")
        if store["type"] == "lvmthin":
            matches = [p for p in thin if (p["vg"], p["lv"]) == (definition["vgname"], definition["thinpool"])]
            require(len(matches) == 1 and matches[0]["lv_state"] == "a", f"Missing or unhealthy thin pool {name}")
            store["thin"] = matches[0]
        store["volumes"] = [v for v in get(root + "storage/" + quote(name, safe="") + "/content")
                            if v["content"] in ("images", "rootdir")]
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
                require(name, f"Unresolved {key} placement")
                if not old or not old.get(key):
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
            used_files += min(size, max(0, volume["used"]))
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
    cpu = sum(g["cpus"] for g in active)
    memory = HOST_MEMORY + sum(g["maxmem"] for g in active)
    for edit in edits:
        vm = edit["after"]
        planned = vm["cpu"][0]
        cores = positive(planned["cores"]) * positive(planned["sockets"])
        ram = positive(vm["memory"][0]["dedicated"]) * MiB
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
    if cpu > current["cpus"]:
        short.append(f"{cpu - current['cpus']} vCPU(s)")
    if memory > current["memory"]:
        short.append(f"{memory - current['memory']} bytes of RAM")
    for name, size in sorted(demands.items()):
        free = free_bytes(name, current["stores"][name], guests)
        if size > free:
            short.append(f"{size - free} bytes on {name}")
    require(not short, "Insufficient capacity. Short by " + ", ".join(short))


def validate(plan, get):
    edits = changes(plan)
    if edits:
        node = plan["variables"]["node_name"]["value"]
        demands = requests(node, edits)
        current = inventory(get, node, demands)
        check(edits, demands, current)


if __name__ == "__main__":
    try:
        with open(sys.argv[1], encoding="utf-8") as file:
            validate(json.load(file), reader())
    except (OSError, HTTPException, ValueError, KeyError, TypeError, IndexError) as exc:
        sys.exit(f"Capacity check refused the plan. {exc}")
