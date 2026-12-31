"""Run over the enrolled node's pinned SSH connection. No Terraform credentials."""

import hashlib
import http.client
import json
import re
import socket
import ssl
import subprocess
import sys


def pve(*args):
    value = subprocess.check_output(["pveum", *args, "--output-format", "json"], timeout=120)
    return json.loads(value) if value.strip() else None


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


MANAGER = "homelab-pdm@pve"
CONSOLE_POOL = "homelab-console"
CONSOLE_PATH = "/pool/" + CONSOLE_POOL


def console_paths():
    pool, = pve("pool", "list", "--poolid", CONSOLE_POOL)
    require(pool.get("comment") == "homelab-platform",
            "The existing homelab-console pool has a foreign owner marker")
    paths = {CONSOLE_PATH}
    for member in pool["members"]:
        require(member["type"] == "qemu" and type(member["vmid"]) is int and member["vmid"] not in (9101, 9102),
                "Console pool contains a platform guest or an invalid pool member")
        paths.add(f"/vms/{member['vmid']}")
    return paths


def reconcile_power():
    # The owner opts a VM in through pool membership. Never grant a console at /.
    pools = {pool["poolid"]: pool for pool in pve("pool", "list")}
    require(not any(name.startswith(CONSOLE_POOL + "/") for name in pools),
            "Nested console pools could inherit the console privilege")
    if CONSOLE_POOL not in pools:
        subprocess.run(["pveum", "pool", "add", CONSOLE_POOL, "--comment", "homelab-platform"],
                       check=True, timeout=120)
    else:
        console_paths()
    roles = {r["roleid"]: r for r in pve("role", "list")}
    for name, rights in {"HomelabPower": {"VM.PowerMgmt", "Sys.PowerMgmt"},
                         "HomelabConsole": {"VM.Console"}}.items():
        if name not in roles:
            subprocess.run(["pveum", "role", "add", name, "--privs", " ".join(sorted(rights))],
                           check=True, timeout=120)
        else:
            require(set(roles[name]["privs"].split(",")) == rights,
                    f"{name} privileges differ from the expected set {sorted(rights)}")


def reconcile(identities):
    if MANAGER in identities:
        reconcile_power()
    users = {u["userid"]: u for u in pve("user", "list", "--full", "1")}
    acl = pve("acl", "list")
    for user, wanted in identities.items():
        if user not in users:
            subprocess.run(["pveum", "user", "add", user, "--comment", "homelab-platform"],
                           check=True, timeout=120)
        else:
            entry = users[user]
            require(entry.get("comment") == "homelab-platform" and entry["enable"] and
                    not entry.get("groups") and not entry.get("expire"),
                    f"Check {user} ownership, enabled state, group memberships and expiry")
        existing = {(row["path"], row["roleid"], bool(row["propagate"])) for row in acl
                    if row["ugid"] == user}
        desired = {("/", role, True) for role in wanted}
        if user == MANAGER:
            desired.add((CONSOLE_PATH, "HomelabConsole", True))
        require(existing <= desired, f"Unexpected ACLs for {user} at {sorted(existing - desired)}")
        for path, role, _ in sorted(desired - existing):
            subprocess.run(["pveum", "acl", "modify", path, "--users", user, "--roles", role,
                            "--propagate", "1"], check=True, timeout=120)


def verify(token, value, pem):
    # Trust only the exact local proxy leaf, whose fingerprint is sent to PDM.
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.load_verify_locations(cadata=pem)
    ctx.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    conn = http.client.HTTPSConnection("127.0.0.1", 8006, context=ctx, timeout=30)
    conn.request("GET", "/api2/json/access/permissions", headers={"Authorization": f"PVEAPIToken={token}={value}"})
    response = conn.getresponse()
    if response.status != 200:
        error = ValueError(f"PVE permissions returned HTTP {response.status} {response.reason}")
        try:
            text = response.read().decode(errors="replace")
            try:
                body = json.loads(text)
                error.diagnostic = json.dumps({k: body[k] for k in ("message", "errors", "error") if k in body})
            except ValueError:
                error.diagnostic = text
        except (OSError, http.client.HTTPException) as read_error:
            raise error from read_error
        finally:
            conn.close()
        raise error
    perms = json.load(response)["data"]
    manager = token.split("!")[0] == MANAGER
    expected = {"VM.PowerMgmt", "Sys.PowerMgmt"} if manager else set()
    require("Sys.Audit" in perms["/"] and "VM.Audit" in perms["/"], "Missing Sys.Audit or VM.Audit at the root")
    require({path for path, privs in perms.items() if "VM.Console" in privs} ==
            (console_paths() if manager else set()),
            "VM.Console access does not match the opted-in pool and VM membership")
    for privileges in perms.values():
        require({key for key in privileges if key.endswith("PowerMgmt")} <= expected,
                "Unexpected power management privileges")
        require("Sys.Console" not in privileges, "Host shell access must remain disabled")
        require(not ({"Sys.Modify", "VM.Allocate", "VM.Config.Disk", "Permissions.Modify"} & privileges.keys()),
                "Unexpected host, VM, disk or permissions modification rights")
    require(expected <= perms["/"].keys(), "Management token is missing VM or host power privileges")


def main(request):
    require(socket.gethostname().split(".")[0] == request["node"], "Connected to the wrong Proxmox host")
    roles = {MANAGER: {"PVEAuditor", "HomelabPower"}, "homelab-agent@pve": {"PVEAuditor"}}
    # Every host has the auditor. The manager and its pool wait for PDM.
    selected = request.get("users", list(roles))
    require(selected and set(selected) <= set(roles), "Unexpected platform account")
    if request["action"] == "prepare":
        reconcile({user: roles[user] for user in selected})
        return {}
    if request["action"] == "issue":
        user, name = request["authid"].split("!")
        require(user in roles and re.fullmatch(r"g[1-9][0-9]*", name),
                "Unexpected platform account or token generation")
        marker = request["reservation"]
        require(re.fullmatch(r"homelab-[a-z0-9]{26}", marker), "Malformed 1Password login reservation")
        existing = pve("user", "token", "list", user)
        if existing:
            require(len(existing) == 1 and existing[0]["tokenid"] == name and
                    existing[0].get("comment") == marker,
                    "Refusing to replace a token outside the expected reservation or generation")
            pve("user", "token", "delete", user, name)
        return pve("user", "token", "add", user, name, "--privsep", "0", "--comment", marker)
    require(request["action"] == "verify" and len(request["tokens"]) == len(selected) and
            {token.split("!")[0] for token in request["tokens"]} == set(selected),
            "Expected exactly one credential for each selected account")
    pem = ssl.get_server_certificate(("127.0.0.1", 8006), timeout=15)
    for authid, value in request["tokens"].items():
        verify(authid, value, pem)
    fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).digest().hex(":").upper()
    return {"fingerprint": fingerprint}


if __name__ == "__main__":
    json.dump(main(json.load(sys.stdin)), sys.stdout)
