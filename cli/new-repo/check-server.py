import json
import re
import socket
import subprocess
import sys
import time
from pathlib import Path
from urllib.request import Request, urlopen

HOURS_WITHOUT_BACKUP = 30
STORAGE_PERCENT = 90
VM_DISK_PERCENT = 90
CPU_PERCENT = 90
FREE_MEMORY_MB = 500
MINUTES_BEFORE_REPORTING = 10

LAB = Path(__file__).parent
KEY = Path("/root/report-key")
FIRST_SEEN = Path("/run/server-problems.json")
SERVER = socket.gethostname()


def proxmox(path, *options):
    command = ["pvesh", "get", path, *options, "--output-format", "json"]
    return json.loads(subprocess.run(command, check=True, stdout=subprocess.PIPE, timeout=60).stdout)


def node(path, *options):
    return proxmox(f"/nodes/{SERVER}/{path}", *options)


def vms():
    found = proxmox("/cluster/resources", "--type", "vm")
    return [vm for vm in found if not vm.get("template") and not vm.get("lock")]


def check_disks():
    for disk in node("disks/list"):
        if disk.get("health", "UNKNOWN") not in ("PASSED", "OK", "UNKNOWN", "SMART Disabled"):
            yield f"Disk {disk['model']} ({disk['serial']}) is failing"


def check_storage():
    for storage in node("storage", "--enabled", "1"):
        if storage["type"] == "pbs":
            continue
        if not storage["active"]:
            yield f"Storage {storage['storage']} isn't working"
        elif storage["used"] / storage["total"] * 100 > STORAGE_PERCENT:
            yield f"Storage {storage['storage']} is over {STORAGE_PERCENT}% full"


def check_load():
    minutes = node("rrddata", "--timeframe", "hour")
    cpu = [minute["cpu"] * 100 for minute in minutes if "cpu" in minute]
    memory = [minute["memavailable"] / 1024**2 for minute in minutes if "memavailable" in minute]
    if sum(cpu) / len(cpu) > CPU_PERCENT:
        yield f"CPU use was over {CPU_PERCENT}% for an hour"
    if sum(memory) / len(memory) < FREE_MEMORY_MB:
        yield f"Free memory was under {FREE_MEMORY_MB} MB for an hour"


def check_vms():
    for vm in vms():
        config = node(f"qemu/{vm['vmid']}/config")
        if vm["status"] != "running":
            if config.get("onboot"):
                yield f"{vm['name']} is off"
        elif "1" in str(config.get("agent", "")).split(",")[0]:
            yield from check_vm_disks(vm)


def check_vm_disks(vm):
    try:
        disks = node(f"qemu/{vm['vmid']}/agent/get-fsinfo")["result"]
    except subprocess.SubprocessError:
        yield f"{vm['name']} isn't responding"
        return
    for disk in disks:
        if disk["type"] in ("squashfs", "iso9660") or not disk.get("total-bytes"):
            continue
        if disk["used-bytes"] / disk["total-bytes"] * 100 > VM_DISK_PERCENT:
            yield f"{disk['mountpoint']} on {vm['name']} is over {VM_DISK_PERCENT}% full"


def check_backups():
    backups = node("storage/backups/content")
    for vm in vms():
        if vm.get("pool") != "backup":
            continue
        created = re.search(r"ctime=(\d+)", node(f"qemu/{vm['vmid']}/config").get("meta", ""))
        times = [backup["ctime"] for backup in backups if backup["vmid"] == vm["vmid"]]
        newest = max(times, default=int(created[1]) if created else 0)
        if time.time() - newest > HOURS_WITHOUT_BACKUP * 3600:
            yield f"{vm['name']} has no backup from the last {HOURS_WITHOUT_BACKUP} hours"
    for backup in backups:
        if backup.get("verification", {}).get("state") == "failed":
            day = time.strftime("%Y-%m-%d", time.localtime(backup["ctime"]))
            yield f"The backup of {backup.get('notes', backup['vmid'])} from {day} can't be read"


def find_problems():
    checks = {
        "disks": check_disks,
        "storage": check_storage,
        "CPU and memory": check_load,
        "VMs": check_vms,
        "backups": check_backups,
    }
    for name, check in checks.items():
        try:
            yield from check()
        except Exception as error:
            print(f"Checking {name}: {error}", file=sys.stderr)
            yield f"Can't check {name}"


def lasting(problems):
    now = time.time()
    before = json.loads(FIRST_SEEN.read_text()) if FIRST_SEEN.exists() else {}
    first_seen = {problem: before.get(problem, now) for problem in problems}
    FIRST_SEEN.write_text(json.dumps(first_seen))
    return [problem for problem, seen in first_seen.items() if now - seen >= MINUTES_BEFORE_REPORTING * 60]


def report(problems):
    domain = (LAB / "domain").read_text().strip()
    headers = {"Authorization": f"Bearer {KEY.read_text().strip()}", "User-Agent": "homelab"}
    address = f"https://enroll.{domain}/servers/{SERVER}"
    urlopen(Request(address, "\n".join(problems).encode(), headers), timeout=30).close()


if __name__ == "__main__":
    report(lasting(find_problems()))
