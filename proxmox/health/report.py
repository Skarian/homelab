#!/usr/bin/python3
"""Send a small health summary without disk, VM or package identifiers."""

from email.utils import parsedate_to_datetime
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import time
from urllib.parse import urlsplit


# This file is also piped into the guest agent. Keep stdout machine-readable.
# Full exceptions stay in the host journal. The cloud sample carries only
# controlled stages and failure classes, never raw guest output or identifiers.
problems = []


def problem(stage, error=None):
    code = ""
    if isinstance(error, subprocess.CalledProcessError):
        code = f"exit {error.returncode}"
    elif isinstance(error, subprocess.TimeoutExpired):
        code = f"timeout after {error.timeout}s"
    elif error:
        code = type(error).__name__
        if isinstance(error, OSError) and error.errno:
            code += f" errno {error.errno}"
    summary = (stage + " " + code).strip()
    problems.append(summary)
    print(summary, file=sys.stderr)
    if error and not isinstance(error, subprocess.SubprocessError):
        print(str(error), file=sys.stderr)
    return False


def read(path, *options, timeout=None):
    node = socket.gethostname().split(".")[0]
    return json.loads(subprocess.check_output(
        ["pvesh", "get", f"/nodes/{node}/{path}", *options, "--output-format", "json"], timeout=timeout))


def security_current(apt_pkg):
    # A fresh PVE or Debian updates list says nothing about the security feed.
    sources = apt_pkg.SourceList()
    sources.read_main_list()
    lists = Path(apt_pkg.config.find_dir("Dir::State::lists"))
    arch = apt_pkg.config.find("APT::Architecture")
    security = [s for s in sources.list if s.dist.endswith("-security")]
    if not security:
        return problem("APT security repository is missing")
    for source in security:
        prefix = apt_pkg.uri_to_filename(f"{source.uri}dists/{source.dist}/")
        packages = lists.glob(f"{prefix}main_binary-{arch}_Packages*")
        if not source.is_trusted:
            return problem("APT security repository is untrusted")
        if not any(p.is_file() and p.stat().st_size for p in packages):
            return problem("APT security package index is missing or empty")
        release = (lists / (prefix + "InRelease")).read_text()
        until = next((line.removeprefix("Valid-Until:").strip() for line in release.splitlines()
                      if line.startswith("Valid-Until:")), None)
        if not until or parsedate_to_datetime(until).timestamp() <= time.time():
            return problem("APT security index has expired or lacks Valid-Until")
    return bool(security)


def updates():
    try:
        import apt
        import apt_pkg
        if not security_current(apt_pkg):
            return None, None
        candidates = [pkg.candidate for pkg in apt.Cache() if pkg.is_upgradable]
        security = sum(any("security" in (src.label + " " + src.archive).lower()
                           for src in ver.origins) for ver in candidates)
        return len(candidates), security
    except (ImportError, OSError, SystemError, ValueError, OverflowError) as exc:
        problem("Read APT security updates", exc)
        return None, None


def summary(stores, pools, disks, packages):
    local = [s for s in stores if s.get("enabled") and s["type"] in ("dir", "lvmthin")]
    if not local:
        raise ValueError("No local storage found")
    health = [str(d.get("health", "UNKNOWN")).upper() for d in disks]
    return {
        "storage": max(100 * s["used"] / s["total"] if s.get("active") and s.get("total") else 100
                       for s in local),
        "metadata": max((100 * p["metadata_used"] / p["metadata_size"]
                         if p["lv_state"] == "a" and p["metadata_size"] else 100 for p in pools), default=0),
        "diskErrors": sum(h not in ("PASSED", "OK", "UNKNOWN") for h in health),
        "diskUnknown": health.count("UNKNOWN"),
        "updates": packages[0], "security": packages[1],
    }


JOB_STATES = ("ok", "pending", "failed", "overdue", "unknown")


def configured(path, section):
    try:
        return section in path.read_text().splitlines()
    except FileNotFoundError:
        return False
    except OSError as exc:
        problem("Read PBS job configuration", exc)
        return True


def awaiting_setup(unit, root=Path("/etc")):
    """Deploy turns a feature on before it has set up the service behind it."""
    if unit == "homelab-bridge.service":
        return not configured(root / "proxmox-backup/datastore.cfg", "datastore: homelab")
    return unit == "homelab-idp.service" and not (root / "homelab-idp.json").exists()


def weekly_job(path, config, section):
    # PBS 4.2 records one state per scheduled job. Task history also contains
    # unrelated manual checks and can rotate away before the next weekly run.
    # A new backup VM reports before Deploy has created its datastore and jobs.
    if not path.exists() and not configured(config, section):
        return "pending"
    try:
        with path.open() as stream:
            record = json.load(stream)
            if not isinstance(record, dict) or len(record) != 1:
                return "unknown"
            if "started" in record:
                if not isinstance(record["started"]["upid"], str) or not record["started"]["upid"]:
                    return "unknown"
                # Do not clear an incident until the in-progress retry finishes.
                age = time.time() - os.fstat(stream.fileno()).st_mtime
                if age < 0:
                    return "unknown"
                return "pending" if age < 86400 else "overdue"
        if "created" in record:
            at, status = record["created"]["time"], "pending"
        else:
            result = record["finished"]["state"]
            if not isinstance(result, dict) or len(result) != 1:
                return "unknown"
            if "OK" not in result:
                return "failed"
            at, status = result["OK"]["endtime"], "ok"
        if type(at) is int and 0 < at <= time.time():
            return status if time.time() - at < 8 * 86400 else "overdue"
    except (KeyError, OSError, TypeError, ValueError) as exc:
        problem("Read scheduled PBS job status", exc)
    return "unknown"


def dashboard_health(role, domain, extra):
    # Run inside a platform VM. The caller supplies no credentials or host settings.
    sys.path.insert(0, "/usr/local/sbin")
    from dashboard import Dashboard
    dashboard = Dashboard(role)
    if role == "management":
        name, product = "home", "datacenter-manager"
        services = ["proxmox-datacenter-api.service", "proxmox-datacenter-privileged-api.service"]
    else:
        name, product = "backup", "backup"
        services = ["proxmox-backup.service", "proxmox-backup-proxy.service"]
    services.append(f"proxmox-{product}-daily-update.timer")
    packages, security = updates()
    result = dict(ready=False, updates=packages, security=security, expires=None)
    if role == "backup":
        state = Path("/var/lib/proxmox-backup/jobstates")
        config = Path("/etc/proxmox-backup")
        result["verify"] = weekly_job(state / "verificationjob-homelab.json", config / "verification.cfg",
                                      "verification: homelab") if extra else "disabled"
        result["gc"] = weekly_job(state / "garbage_collection-homelab.json", config / "datastore.cfg",
                                  "datastore: homelab") if extra else "disabled"
    if domain:
        # A stopped service cannot tell us whether its certificate is valid.
        try:
            with socket.create_connection(("127.0.0.1", dashboard.port), timeout=8) as local:
                with ssl.create_default_context().wrap_socket(local, server_hostname=f"{name}.{domain}") as tls:
                    result["expires"] = int(ssl.cert_time_to_seconds(tls.getpeercert()["notAfter"]))
        except (ssl.SSLCertVerificationError, KeyError, ValueError) as exc:
            problem("Verify dashboard certificate", exc)
            result["expires"] = 0
            return result
        except OSError as exc:
            problem("Connect to dashboard", exc)
            return result
    try:
        stage = "Read dashboard page"
        dashboard.check_page()
        if extra and not awaiting_setup(extra):
            services.append(extra)
        for unit in services:
            stage = "Check " + unit
            subprocess.run(["systemctl", "is-active", "--quiet", unit], check=True)
        if domain:
            stage = "Read Tailscale and Serve status"
            status = json.loads(subprocess.check_output(["tailscale", "status", "--json"]))
            serve = json.loads(subprocess.check_output(["tailscale", "serve", "status", "--json"]))
            if (status.get("BackendState") != "Running" or not status["Self"]["Online"] or
                    serve != {"TCP": {"443": {"TCPForward": f"127.0.0.1:{dashboard.port}"}}}):
                problem("Tailscale is offline or its private forward differs")
                return result
        result["ready"] = True
    except (OSError, KeyError, ValueError, subprocess.SubprocessError) as exc:
        problem(stage, exc)
    return result


def appliance(role, vmid, config):
    # Check the current identity, including after a VM ID has been reused.
    if role not in ("management", "backup") or type(vmid) is not int or vmid < 100:
        problem("Invalid platform placement")
        return None
    try:
        stage = "Verify " + role + " identity"
        vm = read(f"qemu/{vmid}/config", "--current", "1", timeout=15)
        if (vm.get("name") != role or vm.get("template") or
                not {"homelab-platform", f"guest-{role}"} <= set(vm.get("tags", "").split(";"))):
            problem(role + " identity or tags differ from placement")
            return None
        extra = ""
        if role == "management" and config.get("sso"):
            extra = "homelab-idp.service"
        if role == "backup" and config.get("bridge"):
            extra = "homelab-bridge.service"
        stage = "Run " + role + " health probe"
        response = json.loads(subprocess.check_output([
            "qm", "guest", "exec", str(vmid), "--pass-stdin", "1", "--timeout", "70", "--",
            "/usr/bin/timeout", "-k", "3", "60", "/usr/bin/python3", "-IB", "-", role,
            config.get("domain") or "", extra,
        ], input=Path(__file__).read_bytes(), timeout=80))
        if isinstance(response.get("err-data"), str) and response["err-data"]:
            # A guest can return arbitrary stderr. Keep it local and strip terminal controls.
            print(role, re.sub(r"[\x00-\x09\x0b-\x1f\x7f-\x9f]", "", response["err-data"]), file=sys.stderr)
        if response.get("err-truncated"):
            problem(role + " probe stderr was truncated by the guest agent")
        if response.get("exitcode") != 0 or response.get("signal") or response.get("out-truncated"):
            details = [f"{field} {response[field]}" for field in ("exitcode", "signal", "pid")
                       if type(response.get(field)) is int]
            if response.get("out-truncated"):
                details.append("stdout truncated")
            problem(role + " probe failed. " + (", ".join(details) or "No exit status from the guest agent"))
            return None
        data = json.loads(response["out-data"])
        if not isinstance(data["ready"], bool):
            problem(role + " returned invalid ready status")
            return None
        fields = ("updates", "security", "expires")
        if not all(data[k] is None or type(data[k]) is int and 0 <= data[k] < 2**53 for k in fields):
            problem(role + " returned invalid update or certificate measurements")
            return None
        if not data["ready"]:
            problem(role + " dashboard is not ready")
        if data["updates"] is None:
            problem(role + " security index unavailable")
        sample = {k: data[k] for k in ("ready", *fields)}
        if role == "backup":
            for job in ("verify", "gc"):
                value = data.get(job)
                sample[job] = (value if value in JOB_STATES else "unknown") if extra else "disabled"
                if sample[job] in ("failed", "overdue", "unknown"):
                    problem("PBS " + job + " job " + sample[job])
        return sample
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as exc:
        # Stopped VM or an unavailable agent. Keep reporting host and other VM health.
        problem(stage, exc)
        return None


def spare_scan():
    try:
        status = subprocess.check_output(
            ["systemctl", "show", "-p", "ActiveState", "--value", "homelab-storage.service"],
            text=True, timeout=10).strip()
        return {"inactive": "ok", "activating": "pending", "failed": "failed"}.get(status, "unknown")
    except (OSError, subprocess.SubprocessError) as exc:
        problem("Read storage expansion service", exc)
        return "unknown"


def collect(config):
    report = summary(read("storage"), read("disks/lvmthin"), read("disks/list"), updates())
    report["spareScan"] = spare_scan()
    if report["spareScan"] in ("failed", "unknown"):
        problem("Storage expansion service " + report["spareScan"])
    report["appliances"] = {role: appliance(role, vmid, config)
                            for role, vmid in config.get("platform", {}).items() if role in ("management", "backup")}
    return report


def send(config, report):
    url = urlsplit(config["url"])
    if url.scheme != "https" or not url.hostname or not url.path.startswith("/report/"):
        raise ValueError("Invalid monitoring URL")
    # The next sample is due in five minutes, even after network failure.
    conn = HTTPSConnection(url.hostname, url.port or 443, timeout=30)
    try:
        conn.request("POST", url.path, json.dumps(report), {
            "Content-Type": "application/json", "Authorization": "Bearer " + config["token"]})
        response = conn.getresponse()
        if response.status != 200:
            reason = response.read().decode(errors="replace").replace(config["token"], "[redacted]")
            raise RuntimeError(f"Host report returned HTTP {response.status} {reason}")
    finally:
        conn.close()


def main(config):
    problems.clear()

    def diagnostic():
        return {"message": "\n".join(problems), "invocation": os.getenv("INVOCATION_ID")}

    try:
        report = collect(config)
    except Exception as exc:
        problem("Collect Proxmox host health", exc)
        try:
            send(config, {"collectionFailed": True, "diagnostic": diagnostic()})
        except Exception as delivery:
            problem("Also failed to deliver the collection error", delivery)
        raise
    if problems:
        report["diagnostic"] = diagnostic()
    send(config, report)


if __name__ == "__main__":
    if len(sys.argv) == 4:
        print(json.dumps(dashboard_health(*sys.argv[1:])))
    else:
        settings = json.loads(Path("/etc/homelab/report.json").read_text())
        main(settings)
