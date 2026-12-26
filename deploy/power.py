"""Prepare a private power request locally, or execute it once on trusted main."""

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


class PowerSent(RuntimeError):
    """The native POST was attempted and must never be retried automatically."""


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


def prepare(node, generation, target, action, *guests):
    validate(node, generation, target, action)
    require(target == "host" or len(guests) == 1, "Identify exactly one VM")
    for guest in guests:
        suffix = ":onboot[01]" if target == "host" else ""
        require(re.fullmatch(r"[1-9][0-9]*:[a-zA-Z0-9_.-]+:(running|stopped)" + suffix, guest),
                "Expect VMID:name:status and :onboot0 or :onboot1 for a host action")
        if target != "host":
            require(guest.split(":")[0] == target and guest.endswith(":stopped" if action == "start" else ":running"),
                    "Wrong VM or starting state")
    request = [node, generation, target, action]
    print(action, node, "generation", generation, "target", target, "guests", *guests)
    if target == "host":
        print("Host shutdown can force off unresponsive guests. Only onboot1 guests start on boot.")
    print("gh workflow run power.yml --ref main", f"-f node={node} -f generation={generation}",
          f"-f target={target} -f action={action} -f confirm={confirmation(request, guests, int(time.time()))}")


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
    print(f"Verified {len(guests)} guest(s). Sending {action} once. Check Proxmox if interrupted.", flush=True)
    try:
        if host:
            api(prefix + "/status", {"command": action})
            print("Host accepted the request. Verify disappearance or fresh uptime through independent monitoring.")
        else:
            task = api(path + "/" + action, {})
            wait_for_vm(api, node, target, action, before, task)
    except Exception as exc:
        detail = str(exc) if isinstance(exc, RuntimeError) else "No reliable result."
        raise PowerSent("Proxmox may have accepted the command. Inspect the private task log. " + detail) from None


def wait_for_vm(api, node, target, action, before, task):
    prefix = f"nodes/{node}"
    path = f"{prefix}/qemu/{target}/status"
    require(isinstance(task, str) and task.startswith(f"UPID:{node}:"), "Missing task. Check the host before retrying.")
    task_path = f"{prefix}/tasks/{quote(task, safe='')}/status"
    deadline = time.monotonic() + 600
    last = "No completed task observed"
    while time.monotonic() < deadline:
        try:
            result = api(task_path)
            if result["status"] == "stopped":
                require(result["exitstatus"] == "OK", "Power task failed.")
                after = api(path + "/current")
                require(after["name"] == before["name"] and str(after["vmid"]) == target, "VM identity changed")
                # PVE can finish qmreboot before the automatic start.
                fresh = bool(after.get("pid") and after["pid"] != before.get("pid"))
                last = f'Last state {after["status"]}, new process {fresh}'
                if after["status"] == ("stopped" if action == "shutdown" else "running") and (
                        action == "shutdown" or fresh):
                    print("PVE task succeeded. Confirmed VM state", after["status"])
                    return
        except (OSError, http.client.HTTPException):
            pass  # Retry reads only. Never repeat the command.
        time.sleep(3)
    raise RuntimeError("Power state unconfirmed. " + last)


def api_for(node, domain, record, auth):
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
            if data is None and response.status >= 500:
                raise OSError("PVE temporarily unavailable")
            require(response.status == 200, f"Native Proxmox operation returned HTTP {response.status}")
            return json.load(response)["data"]
        finally:
            conn.close()
    return api


def enrollment(domain, token, path, body=None):
    worker = http.client.HTTPSConnection("enroll." + domain, timeout=30)
    try:
        worker.request("GET" if body is None else "POST", path,
                       headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
                       body=None if body is None else json.dumps(body))
        response = worker.getresponse()
        require(response.status == 200, "Enrollment unavailable or confirmation already consumed")
        return json.load(response) if body is None else response.read()
    finally:
        worker.close()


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
    try:
        if sys.argv[1:] == ["--execute"]:
            run()
        else:
            prepare(*sys.argv[1:])
    except PowerSent as exc:
        sys.exit(str(exc))
    except RuntimeError as exc:
        sys.exit("No power command was sent. " + str(exc))
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError, http.client.HTTPException):
        sys.exit("No power command was sent. Check the live inventory and access.")
