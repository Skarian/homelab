"""Execute an owner-approved homelab CLI power request once on trusted main."""

import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import time
from urllib.parse import quote, urlencode

import recovery
from enrollment import enrollment
from diagnostics import http_error, protect, report


# A booting guest ignores ACPI requests and has no agent yet.
BOOT_SECONDS = 90
# Proxmox signals the guest once, then waits. A guest that is still booting never
# sees it, so ask again after each confirmed timeout, for about ten minutes.
STOP_SECONDS = 100
STOP_TRIES = 6


class PowerSent(RuntimeError):
    """The native POST was attempted and its result is not a confirmed timeout."""


class Ignored(PowerSent):
    """Proxmox gave up and the same VM process still runs, so nothing changed."""


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def validate(node, generation, target, action):
    require(re.fullmatch("[a-z][a-z0-9-]{0,62}", node) and re.fullmatch("[1-9][0-9]*", generation),
            "Use the enrolled host key and generation")
    require(target == "host" or re.fullmatch("[1-9][0-9]{2,8}", target), "Use host or one VM ID")
    require(action in ("shutdown", "reboot") or (action == "start" and target != "host"),
            "Only VM start, graceful shutdown and reboot are supported")


def confirmation(request, guests, issued):
    # This binds a manual request to an observed inventory. Authorization
    # comes from the owner-only workflow and protected environment.
    data = json.dumps([request, sorted(guests), issued]).encode()
    return str(issued) + "-" + hashlib.sha256(data).hexdigest()


def execute(api, request, confirmed, reserve):
    node, generation, target, action = request
    validate(*request)
    prefix = f"nodes/{node}"
    host = target == "host"
    path = f"{prefix}/qemu/{target}/status"
    if host:
        machines = [(kind, m) for kind in ("qemu", "lxc") for m in api(f"{prefix}/{kind}") if not m.get("template")]
    else:
        before = api(path + "/current")
        wait = 0
        if action != "start" and before["status"] == "running":
            wait = BOOT_SECONDS - before.get("uptime", BOOT_SECONDS)
        if wait > 0:
            print(f"The VM started recently. Waiting {wait} seconds for it to finish booting.", flush=True)
            time.sleep(wait)
            before = api(path + "/current")
        require(str(before["vmid"]) == target and not before.get("template") and
                before["status"] == ("stopped" if action == "start" else "running"), "Wrong VM or power state")
        machines = [("qemu", before)]
    guests = []
    for kind, vm in machines:
        require(not vm.get("lock") and vm["status"] in ("running", "stopped"), "Guest busy or unavailable")
        identity = f'{vm["vmid"]}:{vm["name"]}:{vm["status"]}'
        if host:
            config = api(f'{prefix}/{kind}/{vm["vmid"]}/config')
            require(not config.get("lock"), "Guest configuration locked")
            identity += f':onboot{int(config.get("onboot", 0))}'
        guests.append(identity)
    issued = int(confirmed.partition("-")[0])
    require(0 <= time.time() - issued <= 900 and confirmation(request, guests, issued) == confirmed,
            "Request expired or inventory changed. Check the target again before authorizing.")
    for kind, vm in machines:
        pending = api(f'{prefix}/{kind}/{vm["vmid"]}/pending')
        require(not any("pending" in row or row.get("delete") for row in pending),
                "Guest has pending changes. Inspect them before changing power.")
    tasks = api(prefix + "/tasks?source=active")
    require(not any(host or str(task.get("id")) == target or task["type"] in ("vzdump", "qmrestore")
                    for task in tasks), "A conflicting task is active")
    reserve(issued)
    print(f"Verified {len(guests)} guest(s). Sending {action}. Check Proxmox if interrupted.", flush=True)
    try:
        if host:
            api(prefix + "/status", {"command": action})
            print("Host accepted the request. Verify disappearance or fresh uptime through independent monitoring.")
        else:
            for attempt in range(1, STOP_TRIES + 1):
                task = api(path + "/" + action, {} if action == "start" else {"timeout": STOP_SECONDS})
                try:
                    wait_for_vm(api, node, target, action, before, task)
                    return
                except Ignored:
                    if attempt == STOP_TRIES:
                        raise
                    print(f"The VM did not react within {STOP_SECONDS} seconds. It is still running. Asking again.",
                          flush=True)
    except Ignored:
        raise
    except Exception as exc:
        detail = str(exc) if isinstance(exc, RuntimeError) else "No reliable result."
        raise PowerSent("Proxmox may have accepted the command. Inspect the private task log. " + detail) from exc


def wait_for_vm(api, node, target, action, before, task):
    prefix = f"nodes/{node}"
    path = f"{prefix}/qemu/{target}/status"
    require(isinstance(task, str) and task.startswith(f"UPID:{node}:"), "Missing task. Check the host before retrying.")
    task_path = f"{prefix}/tasks/{quote(task, safe='')}/status"
    deadline = time.monotonic() + 600
    last = "No completed task observed"
    last_error = None
    while time.monotonic() < deadline:
        try:
            result = api(task_path)
            if result["status"] == "stopped":
                if result["exitstatus"] != "OK":
                    if action != "start" and "got timeout" in result["exitstatus"]:
                        after = api(path + "/current")
                        if after["status"] == "running" and after.get("pid") and after["pid"] == before.get("pid"):
                            raise Ignored(f"The VM ignored {STOP_TRIES} {action} requests and is still running. "
                                          "It may still be starting, or its system may be stuck. Try again later.")
                    failure = RuntimeError("Power task failed.")
                    failure.diagnostic = f"{task} returned {result['exitstatus']}"
                    raise failure
                after = api(path + "/current")
                require(after["name"] == before["name"] and str(after["vmid"]) == target, "VM identity changed")
                # PVE can finish qmreboot before the automatic start.
                fresh = bool(after.get("pid") and after["pid"] != before.get("pid"))
                last = f'Last state {after["status"]}, new process {fresh}'
                if after["status"] == ("stopped" if action == "shutdown" else "running") and (
                        action == "shutdown" or fresh):
                    print("PVE task succeeded. Confirmed VM state", after["status"])
                    return
        except (OSError, http.client.HTTPException) as exc:
            last_error = exc  # Retry reads only. Never repeat the command.
        time.sleep(3)
    raise RuntimeError("Power state unconfirmed. " + last) from last_error


def api_for(node, domain, record, auth):
    protect(auth)
    address = ipaddress.ip_address(record["address"])
    require(address in ipaddress.ip_network("100.64.0.0/10"), "Expected an enrolled tailnet address")
    context = ssl.create_default_context(cadata=record["ca"])
    name = node + "." + domain

    def api(path, data=None):
        conn = http.client.HTTPSConnection(name, 8006, context=context, timeout=30)
        try:
            # Use the enrollment address even if DNS still points at the previous machine.
            conn.sock = context.wrap_socket(socket.create_connection((str(address), 8006), timeout=30),
                                            server_hostname=name)
            headers = {"Authorization": "PVEAPIToken=" + auth}
            if data is not None:
                headers["Content-Type"] = "application/x-www-form-urlencoded"
            conn.request("GET" if data is None else "POST", "/api2/json/" + path,
                         body=None if data is None else urlencode(data), headers=headers)
            response = conn.getresponse()
            if response.status != 200:
                failure = http_error("Native Proxmox operation", response,
                                     OSError if data is None and response.status >= 500 else RuntimeError)
                failure.operation = ("GET " if data is None else "POST ") + path
                raise failure
            return json.load(response)["data"]
        finally:
            conn.close()
    return api


def run():
    env = os.environ
    require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REF"] == "refs/heads/main"
            and env["GITHUB_ACTOR"] == env["GITHUB_REPOSITORY_OWNER"] and env["GITHUB_RUN_ATTEMPT"] == "1",
            "Requires a new owner dispatch on main")
    request = [env[key] for key in ("NODE", "GENERATION", "TARGET", "ACTION")]
    validate(*request)
    node, generation, _, _ = request
    domain = env.get("DOMAIN") or Path("config/domain").read_text().strip()
    require(json.loads(Path("hosts.json").read_text())[node]["generation"] == int(generation),
            "Request does not match declared generation")
    record = enrollment(domain, env["DEPLOY_TOKEN"], "/hosts")["hosts"][node]
    require(record["name"] == node and record["generation"] == int(generation) and record["state"] == "verified",
            "Wrong or unverified enrollment")
    vault = env["RECOVERY_VAULT_ID"]
    auth = f"homelab-pdm@pve!g{generation}"
    title = f"Proxmox {node} {auth}"
    item = recovery.find(vault, title)
    require(item and re.fullmatch("[a-z0-9]{26}", item), "No commissioned power credential")
    secret = recovery.password(recovery.op(vault, "get", item, "--reveal"), vault, title, item, auth,
                               "[a-zA-Z0-9_-]{24,128}")
    def reserve(issued):
        enrollment(domain, env["DEPLOY_TOKEN"], "/power/" + node, {"generation": int(generation), "issued": issued})

    execute(api_for(node, domain, record, auth + "=" + secret), request, env["CONFIRM"], reserve)


if __name__ == "__main__":
    if sys.argv[1:] != ["--execute"]:
        sys.exit("Use homelab host or homelab vm to review and request a power change.")
    try:
        run()
    except PowerSent as exc:
        sys.exit(report("Power request", exc, str(exc)))
    except RuntimeError as exc:
        sys.exit(report("Power preflight", exc, "No power command was sent. " + str(exc)))
    except Exception as exc:
        sys.exit(report("Power preflight", exc, "No power command was sent. Check the live inventory and access."))
