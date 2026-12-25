"""Resolve Terraform selectors against this node before a hardware assignment."""

import re
import subprocess

KINDS = {"proxmox_virtual_environment_hardware_mapping_" + k: k for k in ("usb", "pci")}


def known_selectors(unknown):
    for key in ("usb", "hostpci"):
        blocks = unknown.get(key) or []
        if blocks is True or any(b is True or any(b.get(k) for k in ("host", "mapping", "id")) for b in blocks):
            raise ValueError("Resolve passthrough selectors at plan time, using the mapping name")


def host_links(ssh):
    # Static command on the same pinned connection as bootstrap. No proposal
    # values are shell arguments. Include partitions and USB parent paths.
    command = r"find /sys/class/net /sys/class/block -maxdepth 1 -type l -printf '%l\n'"
    paths = subprocess.check_output([*ssh, command], timeout=30, text=True).splitlines()
    if not any("/block/" in p for p in paths) or not any("/net/" in p for p in paths):
        raise ValueError("Cannot verify host devices")
    return paths


def fields(value):
    result = {}
    for field in value.split(","):
        key, sep, text = field.partition("=")
        result[key if sep else "host"] = text if sep else key
    return result


def local_map(entries, node):
    rows = [entry for entry in entries if entry["node"] == node]
    if len(rows) != 1:
        raise ValueError("Expected one unambiguous mapping for this host")
    return rows[0]


def usb_devices(spec, inventory):
    matches = set()
    for item in inventory:
        if not item.get("usbpath") or item["class"] == 9:
            continue
        path = f"{item['busnum']}-{item['usbpath']}"
        identity = item["vendid"] + ":" + item["prodid"]
        if spec.get("id") and spec["id"].lower() != identity.lower():
            continue
        if not spec.get("path") or spec["path"] == path:
            matches.add(path)
    if len(matches) != 1:
        raise ValueError("USB device absent or ambiguous. Check the port and vendor/product ID")
    return matches


def pci_devices(spec, inventory):
    matches = set()
    for address in spec["path"].split(";"):
        if address.count(":") == 1:
            address = "0000:" + address
        slots = [p for p in inventory if p["id"] == address or p["id"].startswith(address + ".")]
        if not slots:
            raise ValueError("Missing PCI device")
        first = min(slots, key=lambda p: p["id"])
        for prefix in ("", "subsystem_"):
            expected = spec.get(prefix + "id")
            if expected and expected.lower() != ":".join(
                    first[prefix + key].removeprefix("0x").lower() for key in ("vendor", "device")):
                raise ValueError("PCI identity differs from the mapping")
        for item in slots:
            group = item.get("iommugroup", -1)
            expected = spec.get("iommu_group", spec.get("iommugroup"))
            if group < 0 or (expected is not None and int(expected) != group):
                raise ValueError("PCI IOMMU group missing or changed")
            matches.add(item["id"])
    return matches


def assignments(config, kind):
    prefix = "usb" if kind == "usb" else "hostpci"
    for key, text in config.items():
        if re.fullmatch(prefix + r"\d+", key):
            device = fields(text)
            if device.get("host") != "spice":
                yield device


def validate(node, get, guests, edits, mappings):
    root = f"nodes/{node}/"
    bridges = {nic["bridge"] for e in edits for nic in e["after"].get("network_device") or [] if nic.get("bridge")}
    wanted = {"usb": [], "pci": []}
    for index, edit in enumerate(edits):
        owner = edit["before"]["vm_id"] if edit["actions"] == ["update"] else f"new-{index}"
        for key, kind in (("usb", "usb"), ("hostpci", "pci")):
            for device in edit["after"].get(key) or []:
                if device.get("host") != "spice":
                    if not device.get("mapping"):
                        raise ValueError("Use a Proxmox hardware mapping with the deployment API token")
                    wanted[kind].append((owner, device["mapping"]))
    hardware = mappings or any(wanted.values())
    if not hardware and not bridges:
        return
    interfaces = get(root + "network")
    if bridges - {i["iface"] for i in interfaces if i.get("active") and i["type"] in ("bridge", "OVSBridge", "vnet")}:
        raise ValueError("Missing or inactive network bridge on the target host")
    if not hardware:
        return

    # Protect storage paths and in-use networking, including bridge/bond members.
    busy = {i["iface"] for i in interfaces if i.get("active") or i.get("gateway") or i.get("address")}
    for interface in interfaces:
        for key in ("bridge_ports", "slaves", "bond_slaves"):
            busy.update((interface.get(key) or "").split())
    protected = set()
    for path in get.links():
        if "/block/" in path or path.split("/")[-1] in busy:
            protected.update(path.split("/"))

    configs = [(vmid, g["config"]) for vmid, g in guests.items() if g["kind"] == "qemu"]
    for vmid, g in guests.items():
        if g["kind"] == "qemu" and g.get("status") == "running":
            configs.append((vmid, get(root + f"qemu/{vmid}/config?current=1")))

    for kind, devices in wanted.items():
        planned = [(m["name"], local_map(m["map"], node)) for k, m in mappings if kind == k]
        if not devices and not planned:
            continue
        inventory = get(root + "hardware/" + ("usb" if kind == "usb" else "pci?pci-class-blacklist="))
        resolve = usb_devices if kind == "usb" else pci_devices
        live = {m["id"]: m for m in get(f"cluster/mapping/{kind}?check-node={node}")}

        def mapped(name):
            mapping = live.get(name)
            if not mapping or any(e["severity"] == "error" for e in mapping.get("errors", [])):
                raise ValueError(f"Missing or stale {kind} mapping {name}")
            return resolve(local_map(map(fields, mapping["map"]), node), inventory)

        owners = {}
        used = set()
        for vmid, config in configs:
            for device in assignments(config, kind):
                if "mapping" in device:
                    used.add(device["mapping"])
                    paths = mapped(device["mapping"])
                else:
                    selector = device["host"]
                    field = "id" if kind == "usb" and ":" in selector else "path"
                    paths = resolve({field: selector}, inventory)
                for path in paths:
                    if owners.setdefault(path, vmid) != vmid:
                        raise ValueError(f"Multiple owners of {kind} device")
        proposed = {}
        for name, spec in planned:
            paths = resolve(spec, inventory)
            if name in proposed or (name in used and paths != mapped(name)):
                raise ValueError(f"Duplicate mapping or reassignment in use. Detach {name} first")
            proposed[name] = paths
        claimed = {}
        for owner, name in devices:
            for path in proposed.get(name) or mapped(name):
                if path in claimed or owners.get(path, owner) != owner:
                    raise ValueError(f"Device {name} already assigned. Detach it first")
                if path in protected:
                    raise ValueError(f"Device {name} provides host storage or networking")
                claimed[path] = owner
        if kind == "pci":
            for item in inventory:
                if item["id"] in claimed:
                    group = item["iommugroup"]
                    if any(p["iommugroup"] == group and claimed.get(p["id"]) != claimed[item["id"]]
                           for p in inventory):
                        raise ValueError("Assign the entire isolated PCI IOMMU group to one VM")
