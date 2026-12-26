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
    value = subprocess.check_output(["pveum", *args, "--output-format", "json"], timeout=45)
    return json.loads(value) if value.strip() else None


def require(ok):
    if not ok:
        raise ValueError("Unexpected PVE account or privileges")


def reconcile(identities):
    powers = {"VM.PowerMgmt", "Sys.PowerMgmt"}
    roles = {r["roleid"]: r for r in pve("role", "list")}
    if "HomelabPower" not in roles:
        subprocess.run(["pveum", "role", "add", "HomelabPower", "--privs", " ".join(sorted(powers))],
                       check=True, timeout=45)
    else:
        require(set(roles["HomelabPower"]["privs"].split(",")) == powers)
    users = {u["userid"]: u for u in pve("user", "list", "--full", "1")}
    acl = pve("acl", "list")
    for user, wanted in identities.items():
        if user not in users:
            subprocess.run(["pveum", "user", "add", user, "--comment", "homelab-platform"],
                           check=True, timeout=45)
        else:
            entry = users[user]
            require(entry.get("comment") == "homelab-platform" and entry["enable"] and
                    not entry.get("groups") and not entry.get("expire"))
        existing = {(row["path"], row["roleid"], bool(row["propagate"])) for row in acl
                    if row["ugid"] == user}
        desired = {("/", role, True) for role in wanted}
        require(existing <= desired)
        if existing != desired:
            subprocess.run(["pveum", "acl", "modify", "/", "--users", user,
                            "--roles", ",".join(sorted(wanted)), "--propagate", "1"],
                           check=True, timeout=45)


def verify(token, value, pem):
    # Trust only the exact local proxy leaf, whose fingerprint is sent to PDM.
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False
    ctx.load_verify_locations(cadata=pem)
    ctx.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
    conn = http.client.HTTPSConnection("127.0.0.1", 8006, context=ctx, timeout=30)
    conn.request("GET", "/api2/json/access/permissions", headers={"Authorization": f"PVEAPIToken={token}={value}"})
    response = conn.getresponse()
    require(response.status == 200)
    perms = json.load(response)["data"]
    expected = {"VM.PowerMgmt", "Sys.PowerMgmt"} if token.startswith("homelab-pdm@") else set()
    require("Sys.Audit" in perms["/"] and "VM.Audit" in perms["/"])
    for privileges in perms.values():
        require({key for key in privileges if key.endswith("PowerMgmt")} <= expected)
        require(not ({"Sys.Modify", "VM.Allocate", "VM.Config.Disk", "Permissions.Modify"} & privileges.keys()))
    require(expected <= perms["/"].keys())


def main(request):
    require(socket.gethostname().split(".")[0] == request["node"])
    roles = {"homelab-pdm@pve": {"PVEAuditor", "HomelabPower"}, "homelab-agent@pve": {"PVEAuditor"}}
    if request["action"] == "prepare":
        reconcile(roles)
        return {}
    if request["action"] == "issue":
        user, name = request["authid"].split("!")
        require(user in roles and re.fullmatch(r"g[1-9][0-9]*", name))
        marker = request["reservation"]
        require(re.fullmatch(r"homelab-[a-z0-9]{26}", marker))
        existing = pve("user", "token", "list", user)
        if existing:
            require(len(existing) == 1 and existing[0]["tokenid"] == name and
                    existing[0].get("comment") == marker)
            pve("user", "token", "delete", user, name)
        return pve("user", "token", "add", user, name, "--privsep", "0", "--comment", marker)
    require(request["action"] == "verify" and len(request["tokens"]) == len(roles) and
            {token.split("!")[0] for token in request["tokens"]} == set(roles))
    pem = ssl.get_server_certificate(("127.0.0.1", 8006), timeout=15)
    for authid, value in request["tokens"].items():
        verify(authid, value, pem)
    fingerprint = hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem)).digest().hex(":").upper()
    return {"fingerprint": fingerprint}


if __name__ == "__main__":
    json.dump(main(json.load(sys.stdin)), sys.stdout)
