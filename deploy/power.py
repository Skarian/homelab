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
        require(re.fullmatch(r"[1-9][0-9]*:[a-zA-Z0-9_.-]+:(running|stopped)", guest),
                "Expect VMID:name:status for each guest")
        if target != "host":
            require(guest.split(":")[0] == target and guest.endswith(":stopped" if action == "start" else ":running"),
                    "Wrong VM or starting state")
    request = [node, generation, target, action]
    print(action, node, "generation", generation, "target", target, "guests", *guests)
    print("gh workflow run power.yml --ref main", f"-f node={node} -f generation={generation}",
          f"-f target={target} -f action={action} -f confirm={confirmation(request, guests, int(time.time()))}")


def execute(api, request, confirmed):
    node, generation, target, action = request
    validate(*request)
    prefix = f"nodes/{node}"
    host = target == "host"
    path = f"{prefix}/qemu/{target}/status"
    if host:
        machines = [m for kind in ("qemu", "lxc") for m in api(f"{prefix}/{kind}") if not m.get("template")]
    else:
        before = api(path + "/current")
        require(str(before["vmid"]) == target and not before.get("template") and
                before["status"] == ("stopped" if action == "start" else "running"), "Wrong VM or power state")
        machines = [before]
    guests = []
    for vm in machines:
        require(not vm.get("lock") and vm["status"] in ("running", "stopped"), "Guest busy or unavailable")
        guests.append(f'{vm["vmid"]}:{vm["name"]}:{vm["status"]}')
    issued = int(confirmed.partition("-")[0])
    require(0 <= time.time() - issued <= 900 and confirmation(request, guests, issued) == confirmed,
            "Request expired or inventory changed. Check the target again before authorizing.")
    print(f"Verified {len(guests)} guest(s) for {action}.", flush=True)
    if host:
        api(prefix + "/status", {"command": action})
        print("Host accepted the request. Verify disappearance or fresh uptime through independent monitoring.")
        return
    task = api(path + "/" + action, {})
    require(isinstance(task, str) and task.startswith(f"UPID:{node}:"), "Missing task. Check the host before retrying.")
    task_path = f"{prefix}/tasks/{quote(task, safe='')}/status"
    deadline = time.monotonic() + 600
    while time.monotonic() < deadline:
        result = api(task_path)
        if result["status"] == "stopped":
            require(result["exitstatus"] == "OK", "Power task failed. Inspect the private PVE task log.")
            after = api(path + "/current")
            require(after["name"] == before["name"] and str(after["vmid"]) == target, "VM identity changed")
            if action == "shutdown":
                done = after["status"] == "stopped"
            else:
                # PVE may finish qmreboot while the automatic start is pending.
                done = after["status"] == "running" and after.get("pid") and (
                    action == "start" or after["pid"] != before["pid"])
            if done:
                print("PVE task succeeded. Confirmed VM state", after["status"])
                return
        time.sleep(3)
    raise RuntimeError("Power state unconfirmed. Inspect PVE before retrying.")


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
            require(response.status == 200, f"Native Proxmox operation returned HTTP {response.status}")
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
    worker = http.client.HTTPSConnection("enroll." + domain, timeout=30)
    try:
        worker.request("GET", "/hosts", headers={"Authorization": "Bearer " + env["DEPLOY_TOKEN"]})
        response = worker.getresponse()
        require(response.status == 200, "Enrollment identity unavailable")
        record = json.load(response)["hosts"][node]
    finally:
        worker.close()
    require(record["name"] == node and record["generation"] == int(generation) and record["state"] == "verified",
            "Wrong or unverified enrollment")
    vault = env["RECOVERY_VAULT_ID"]
    auth = f"homelab-pdm@pve!g{generation}"
    title = f"Proxmox {node} {auth}"
    item = recovery.find(vault, title)
    require(item and re.fullmatch("[a-z0-9]{26}", item), "No commissioned power credential")
    secret = recovery.password(recovery.op(vault, "get", item, "--reveal"), vault, title, item, auth,
                               "[a-zA-Z0-9_-]{24,128}")
    execute(api_for(node, domain, record, auth + "=" + secret), request, env["CONFIRM"])


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--execute"]:
            run()
        else:
            prepare(*sys.argv[1:])
    except RuntimeError as exc:
        sys.exit(str(exc))
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError, http.client.HTTPException):
        sys.exit("Power request unconfirmed. Check the live inventory and private task log before retrying.")
