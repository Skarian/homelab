#!/usr/bin/python3
"""Send a small health summary without disk, VM or package identifiers."""

from http.client import HTTPSConnection
import json
from pathlib import Path
import socket
import subprocess
import time
from urllib.parse import urlsplit


def read(path):
    node = socket.gethostname().split(".")[0]
    return json.loads(subprocess.check_output(
        ["pvesh", "get", f"/nodes/{node}/{path}", "--output-format", "json"]))


def updates():
    # Unpopulated or stale indices must not be interpreted as a clean bill of health.
    try:
        import apt
        lists = Path("/var/lib/apt/lists")
        if not any(time.time() - p.stat().st_ctime < 7 * 86400 for p in lists.glob("*InRelease")):
            return None, None
        candidates = [pkg.candidate for pkg in apt.Cache() if pkg.is_upgradable]
        security = sum(any("security" in (src.label + " " + src.archive).lower()
                           for src in ver.origins) for ver in candidates)
        return len(candidates), security
    except (ImportError, OSError, SystemError):
        return None, None


def summary(stores, pools, disks, packages, backup):
    local = [s for s in stores if s.get("enabled") and s["type"] in ("dir", "lvmthin")]
    if not local:
        raise ValueError("No local storage found")
    health = [str(d.get("health", "UNKNOWN")).upper() for d in disks]
    report = {
        "storage": max(100 * s["used"] / s["total"] if s.get("active") and s.get("total") else 100
                       for s in local),
        "metadata": max((100 * p["metadata_used"] / p["metadata_size"]
                         if p["lv_state"] == "a" and p["metadata_size"] else 100 for p in pools), default=0),
        "diskErrors": sum(h not in ("PASSED", "OK", "UNKNOWN") for h in health),
        "diskUnknown": health.count("UNKNOWN"),
        "updates": packages[0], "security": packages[1],
    }
    if backup is not None:
        report.update(lastBackup=backup["lastBackup"], failed=backup["failed"])
    return report


def collect():
    path = Path("/var/lib/homelab/backup.json")
    backup = json.loads(path.read_text()) if path.exists() else None
    return summary(read("storage"), read("disks/lvmthin"), read("disks/list"), updates(), backup)


def send(config, report):
    url = urlsplit(config["url"])
    if url.scheme != "https" or not url.hostname or not url.path.startswith("/report/"):
        raise ValueError("Invalid monitoring URL")
    conn = HTTPSConnection(url.hostname, url.port or 443)
    try:
        conn.request("POST", url.path, json.dumps(report), {
            "Content-Type": "application/json", "Authorization": "Bearer " + config["token"]})
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"Host report returned HTTP {response.status}")
    finally:
        conn.close()


if __name__ == "__main__":
    send(json.loads(Path("/etc/homelab/report.json").read_text()), collect())
