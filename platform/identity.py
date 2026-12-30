"""Run the dashboard-only Tailscale issuer and register one explicit owner."""

import grp
import http.client
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

from dashboard import Dashboard, require


REALM = "tailscale"
MARK = "homelab-owner"
CLIENTS = Path("/etc/homelab-idp.json")
KEY = Path("/run/homelab-idp.join")
UNIT = "homelab-idp.service"
# The issuer runs on management. A forged login there must not be able
# to delete backups or change retention on the independent PBS appliance.
ROLES = {"management": ("home", "Administrator"), "backup": ("backup", "Audit")}


def registration(domain, role, secret):
    require(re.fullmatch(r"[a-zA-Z0-9]{32}", secret), "Invalid client secret")
    require(re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,}", domain), "Invalid dashboard domain")
    return {"client_name": role, "client_id": "homelab-" + role, "client_secret": secret,
            "redirect_uris": [f"https://{ROLES[role][0]}.{domain}"]}


def discovery(issuer, name):
    conn = http.client.HTTPSConnection(issuer.removeprefix("https://"), timeout=8)
    try:
        conn.request("GET", "/.well-known/" + name)
        reply = conn.getresponse()
        if reply.status in (502, 503, 504):
            raise ConnectionError(f"Identity service returned HTTP {reply.status} {reply.reason}")
        require(reply.status == 200, f"Issuer discovery returned HTTP {reply.status} {reply.reason}")
        return json.loads(reply.read(65536))
    finally:
        conn.close()


def public_key():
    # tsidp grants its optional localhost listener client administration
    # rights. Leave it closed. Read the signing state as the service user.
    return json.loads(subprocess.check_output(
        ["/usr/bin/python3", "-I", "/usr/local/sbin/homelab-issuer-key"],
        user="homelab-idp", group="homelab-idp", extra_groups=[], timeout=15))


def available(issuer, local=False):
    metadata = discovery(issuer, "openid-configuration")
    require(metadata["issuer"] == issuer and metadata["authorization_endpoint"] == issuer + "/authorize"
            and metadata["token_endpoint"] == issuer + "/token"
            and metadata["jwks_uri"] == issuer + "/.well-known/jwks.json", "Unexpected login service")
    if local:
        # Refuse a surviving older installation at the expected tailnet name.
        keys = discovery(issuer, "jwks.json")
        require(keys["keys"] == [public_key()], "Unexpected identity server")


def install(path, data, group=None):
    # Neither directory is writable by the service. Never follow a previous join file.
    with tempfile.NamedTemporaryFile(dir=path.parent, mode="w", delete=False) as new:
        try:
            new.write(data)
            new.flush()
            if group:
                os.fchown(new.fileno(), 0, grp.getgrnam(group).gr_gid)
                os.fchmod(new.fileno(), 0o440)
            os.replace(new.name, path)
        finally:
            Path(new.name).unlink(missing_ok=True)


def start(request, issuer):
    require(socket.gethostname().split(".")[0] == "management", "Wrong identity VM")
    clients = {}
    for role in ROLES:
        client = registration(request["domain"], role, request["clients"][role])
        clients[client["client_id"]] = client
    if CLIENTS.exists():
        current = json.loads(CLIENTS.read_text())
        if current != clients:
            old = request.get("previous")
            require(old and current == {"homelab-" + role: registration(request["domain"], role, old[role])
                                        for role in ROLES}, "Check existing dashboard clients")
            install(CLIENTS, json.dumps(clients))
    else:
        install(CLIENTS, json.dumps(clients))

    # A normal reboot uses persistent tsnet state. Never supply a reusable OAuth secret.
    def peer():
        status = json.loads(subprocess.check_output(["tailscale", "status", "--json"], timeout=20))
        require(status["BackendState"] == "Running", "Management network unavailable")
        for device in (status.get("Peer") or {}).values():
            if device["DNSName"] == issuer.removeprefix("https://") + ".":
                require(device.get("Tags") == ["tag:homelab-idp"], "Wrong identity service tag")
                return device

    if not peer() and not request.get("key"):
        return {"needs_login": True}
    key = request.get("key")
    try:
        if key:
            install(KEY, key, "homelab-idp")
        subprocess.run(["systemctl", "enable", UNIT], check=True, timeout=30, capture_output=True)
        action = "restart" if key or request.get("previous") else "start"
        subprocess.run(["systemctl", action, UNIT], check=True, timeout=60)
        deadline = time.monotonic() + 140
        last_failure = None
        state = "not found"
        while time.monotonic() < deadline:
            device = peer()
            state = "missing" if not device else "offline"
            if device and device.get("Online"):
                state = "online, discovery unavailable"
                try:
                    available(issuer, local=True)
                    return {"issuer": issuer}
                except (OSError, http.client.HTTPException, json.JSONDecodeError) as error:
                    last_failure = error
            time.sleep(2)
        raise TimeoutError(f"Identity provider unreachable after 140s. Peer {state}") from last_failure
    finally:
        KEY.unlink(missing_ok=True)


def realm(api, role, issuer, owner, secret, previous=None):
    require(re.fullmatch(r"[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|[a-zA-Z0-9_.-]+@(?:github|passkey)", owner), "Invalid owner login")
    require(re.fullmatch(r"[a-zA-Z0-9]{32}", secret), "Invalid client secret")
    path = "config/access/openid"
    spec = {"realm": REALM, "issuer-url": issuer, "username-claim": "email", "autocreate": False,
            "client-id": "homelab-" + role, "client-key": secret, "comment": MARK}
    if REALM not in {item["realm"] for item in api(path)}:
        require(not any(item["realm"] == REALM for item in api("access/domains")), "Conflicting login realm")
        api(path, "POST", spec)
    config = api(path + "/" + REALM)
    if previous and config.get("client-key") != secret:
        prior = {**spec, "client-key": previous}
        require(all(config.get(k) == v for k, v in prior.items()) and not config.get("audiences"),
                "Refusing to replace an unrelated OpenID client")
        api(path + "/" + REALM, "PUT", {"client-key": secret})
        config = api(path + "/" + REALM)
    require(all(config.get(k) == v for k, v in spec.items()) and not config.get("audiences"),
            "Unexpected Tailscale login configuration")
    if owner.endswith(("@github", "@passkey")):
        # tsidp adds its own hostname to these in the email claim that Proxmox matches.
        owner += "." + issuer.removeprefix("https://")
    uid = f"{owner}@{REALM}"
    def owners():
        return [u for u in api("access/users") if u["userid"].endswith("@" + REALM)]

    users = owners()
    if not users:
        api("access/users", "POST", {"userid": uid, "comment": MARK})
        users = owners()
    require(len(users) == 1 and users[0]["userid"] == uid and users[0].get("comment") == MARK
            and users[0].get("enable", True) and not users[0].get("expire"), "Unexpected dashboard owner")
    require(api(f"access/users/{quote(uid, safe='')}/token") == [], "Unexpected owner API tokens")
    roleid = ROLES[role][1]

    def grants():
        return [g for g in api("access/acl") if g["ugid"] == uid]

    current = grants()
    if not current:
        api("access/acl", "PUT", {"auth-id": uid, "path": "/", "role": roleid, "propagate": True})
        current = grants()
    require(len(current) == 1 and current[0]["roleid"] == roleid and current[0]["path"] == "/"
            and current[0]["propagate"], "Unexpected owner grant")
    return {"realm": REALM}


def configure(request):
    suffix = request["suffix"]
    require(re.fullmatch(r"[a-z0-9-]+\.ts\.net", suffix), "Invalid tailnet suffix")
    issuer = "https://homelab-idp." + suffix
    if "clients" in request:
        return start(request, issuer)
    available(issuer)
    role = request["role"]
    dashboard = Dashboard(role)
    dashboard.admin(request["password"])
    return realm(dashboard.api, role, issuer, request["owner"], request["secret"], request.get("previous"))


if __name__ == "__main__":
    json.dump(configure(json.load(sys.stdin)), sys.stdout)
