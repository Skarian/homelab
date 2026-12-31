"""Bootstrap native access over a pinned SSH session inside a platform VM."""

import http.client
from http.cookies import SimpleCookie
import ipaddress
import json
import os
import re
import socket
import ssl
import subprocess
import sys
import time
from urllib.parse import quote


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def bootstrap_login(password):
    # The initial Debian cloud login is locked. Never reset an existing account.
    client = ipaddress.ip_address(os.environ["HOMELAB_CLIENT"])
    for address in ("127.0.0.1", client):
        context = f"user=root,host={address},addr={address}"
        settings = set(subprocess.check_output(["sshd", "-T", "-C", context], text=True).splitlines())
        require({"passwordauthentication no", "kbdinteractiveauthentication no"} <= settings and
                settings.intersection({"permitrootlogin no", "permitrootlogin without-password",
                                       "permitrootlogin prohibit-password"}),
                "Require key-only SSH before enabling local recovery")
    shadow = subprocess.check_output(["getent", "shadow", "root"], text=True).split(":")[1]
    if shadow in {"!", "*", "!*", "!!"}:
        require(re.fullmatch("[a-zA-Z0-9]{32}", password), "Invalid recovery password")
        subprocess.run(["chpasswd"], input=f"root:{password}\n", text=True, check=True)


class Dashboard:
    def __init__(self, role):
        require(role == socket.gethostname().split(".")[0] and role in ("management", "backup"), "Wrong dashboard")
        if role == "management":
            self.port, self.cert, self.product = 8443, "/etc/proxmox-datacenter-manager/auth/api.pem", "PDM"
        else:
            self.port, self.cert, self.product = 8007, "/etc/proxmox-backup/proxy.pem", "PBS"
        self.headers = {}

    def connect(self):
        # The VM's own proxy certificate is the trust anchor, including after ACME renewal.
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        ctx.check_hostname = False
        ctx.load_verify_locations(self.cert)
        ctx.verify_flags |= ssl.VERIFY_X509_PARTIAL_CHAIN
        return http.client.HTTPSConnection("127.0.0.1", self.port, timeout=120, context=ctx)

    def check_page(self):
        conn = self.connect()
        try:
            conn.request("GET", "/")
            result = conn.getresponse()
            page = result.read(1048576)
            require(result.status == 200 and b"<title>" in page and b"<script" in page,
                    f"Missing {self.product} dashboard UI (HTTP {result.status}, read {len(page)} bytes)")
        finally:
            conn.close()

    def api(self, path, method="GET", data=None):
        conn = self.connect()
        body = None if data is None else json.dumps(data)
        # The native APIs parse JSON *instead of* the query string if the
        # content type is set, even on GET. That can silently drop a namespace.
        headers = {**self.headers, "Content-Type": "application/json"} if body is not None else self.headers
        conn.request(method, "/api2/json/" + path, body=body, headers=headers)
        res = conn.getresponse()
        if res.status != 200:
            kind = ConnectionError if res.status in (502, 503, 504) and method == "GET" else ValueError
            error = kind(f"{self.product} {method} {path.split('?')[0]} returned HTTP {res.status}")
            try:
                # Never dump a response with tickets, cookies or CSRF tokens.
                text = res.read().decode(errors="replace")
                try:
                    body = json.loads(text)
                    if isinstance(body, dict):
                        text = json.dumps({k: body[k] for k in ("message", "errors", "error") if k in body})
                    else:
                        text = ""
                except ValueError:
                    # Plain-text errors are already readable.
                    text = text.strip()
                error.diagnostic = f"{res.reason}\n{text}"
            except (OSError, http.client.HTTPException) as read_error:
                raise error from read_error
            finally:
                conn.close()
            raise error
        if path == "access/ticket":
            cookie = SimpleCookie()
            for key, value in res.getheaders():
                if key.lower() == "set-cookie":
                    cookie.load(value)
            self.session = cookie.get(f"__Host-{self.product}AuthCookie")
        response = json.load(res)
        conn.close()
        return response.get("data")

    def admin(self, password):
        bootstrap_login(password)
        ticket = self.api("access/ticket", "POST", {"username": "root@pam", "password": password})
        require(ticket["username"] == "root@pam", "Unexpected login")
        session = self.session.OutputString(attrs=[]) if self.session else f"{self.product}AuthCookie=" + quote(ticket["ticket"], safe="")
        self.headers = {"Cookie": session,
                        "CSRFPreventionToken": ticket["CSRFPreventionToken"]}


AUDITOR = "operations@pdm"
AGENT = AUDITOR + "!agent"


def reader(dashboard, reservation=None):
    api = dashboard.api
    users = {row["userid"]: row for row in api("access/users")}
    if AUDITOR not in users:
        require(reservation, "Expected auditor missing")
        api("access/users", "POST", {"userid": AUDITOR, "comment": "homelab-platform"})
    else:
        require(users[AUDITOR].get("comment") == "homelab-platform", "Foreign auditor")
    endpoint = f"access/users/{AUDITOR}/token"
    tokens = api(endpoint)
    if reservation:
        require(re.fullmatch(r"homelab-[a-z0-9]{26}", reservation), "Missing vault reservation")
        require(not tokens or len(tokens) == 1 and tokens[0]["tokenid"] == AGENT and
                tokens[0].get("comment") == reservation, "Unaccounted auditor token")
    else:
        require(len(tokens) == 1 and tokens[0]["tokenid"] == AGENT, "Unexpected dashboard tokens")
    grants = api("access/acl")
    for auth in ([AUDITOR] if reservation else [AUDITOR, AGENT]):
        current = [r for r in grants if r["ugid"] == auth]
        if not current:
            api("access/acl", "PUT", {"auth-id": auth, "path": "/resource", "role": "ResourceAuditor"})
        else:
            require(len(current) == 1 and current[0]["path"] == "/resource" and
                    current[0]["roleid"] == "ResourceAuditor" and current[0]["propagate"], "Unexpected dashboard ACL")
    if reservation:
        if tokens:
            api(endpoint + "/agent", "DELETE")
        return api(endpoint + "/agent", "POST", {"comment": reservation})


def register(api, remotes, refresh=False):
    current = {r["id"]: r for r in api("remotes/remote")}
    updated = []
    for name, remote in remotes.items():
        require(re.fullmatch(r"[a-z][a-z0-9-]*", name), "Invalid PVE name")
        spec = {"authid": remote["authid"], "nodes": [remote["address"] + ",fingerprint=" + remote["fingerprint"]],
                "token": remote["token"]}
        if name not in current:
            api("remotes/remote", "POST", {"id": name, "type": "pve", **spec})
            updated.append(name)
        else:
            prior = current[name]
            require(prior["type"] == "pve" and re.fullmatch(r"homelab-pdm@pve!g[1-9][0-9]*", prior["authid"])
                    and not prior.get("disable"), "Existing remote is not managed")
            if refresh or prior["authid"] != spec["authid"] or prior["nodes"] != spec["nodes"]:
                require(int(prior["authid"].split("!g")[1]) <= int(spec["authid"].split("!g")[1]),
                        "Refuse remote generation rollback")
                api(f"remotes/remote/{name}", "PUT", spec)
                updated.append(name)
    return updated


def rotate(request):
    role, password, prior = request["role"], request["password"], request["previous"]
    require(all(re.fullmatch(r"[A-Za-z0-9]{32}", p) for p in (password, prior)) and password != prior,
            "Invalid console rotation")
    dashboard = Dashboard(role)
    shadow = subprocess.check_output(["getent", "shadow", "root"], text=True).split(":")[1]
    require(shadow.startswith("$"), "Cannot rotate a locked account")
    try:
        dashboard.admin(prior)
    except ValueError:
        # A retry may find the replacement already active. Keep the original
        # failure in the exception chain if the new credential also fails.
        Dashboard(role).admin(password)
    else:
        require(subprocess.check_output(["getent", "shadow", "root"], text=True).split(":")[1] == shadow,
                "The console account changed during rotation")
        subprocess.run(["chpasswd"], input=f"root:{password}\n", text=True, check=True)
        Dashboard(role).admin(password)
    return {"verified": role}


def management(request):
    if request["action"] == "rotate":
        return rotate(request)
    dashboard = Dashboard("management")
    dashboard.admin(request["password"])
    if request["action"] == "issue":
        return reader(dashboard, request["reservation"])
    require(request["action"] == "configure", "Unexpected operation")
    reader(dashboard)
    updated = register(dashboard.api, request["remotes"], request.get("refresh", False))
    dashboard.headers = {"Authorization": f"PDMAPIToken {AGENT}:" + request["agent"]}
    require(dashboard.api("access/permissions") == {"/resource": {"Resource.Audit": True}}, "Unexpected reader rights")
    for name in request["remotes"]:
        # The aggregate can still return cached resources just after a host goes offline.
        # A busy host can also drop one connection long after registration.
        for attempt in range(5):
            try:
                nodes = dashboard.api(f"pve/remotes/{name}/nodes")
                break
            except (OSError, ValueError):
                if attempt == 4:
                    raise
                time.sleep(5)
        require(len(nodes) == 1 and nodes[0]["node"] == name and nodes[0]["status"] == "online",
                f"Expected one online node named {name}")
    for attempt in range(5):
        if attempt:
            time.sleep(5)
        inventory = {r["remote"]: r for r in dashboard.api("resources/list?max-age=0")}
        if all(name in inventory and not inventory[name].get("error") and inventory[name].get("resources")
               for name in request["remotes"]):
            return {"updated": updated, "counts": {
                name: len(inventory[name]["resources"]) for name in request["remotes"]}}
    failures = []
    for name in request["remotes"]:
        entry = inventory.get(name)
        if not entry:
            failures.append(f"{name} is absent from the remote list")
        elif entry.get("error") or not entry.get("resources"):
            failures.append(f"{name}  {entry.get('error') or 'No resources reported'}")
    raise ValueError("Missing dashboard inventory after five checks\n" + "\n".join(failures))


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "check":
        Dashboard(sys.argv[2]).check_page()
    else:
        json.dump(management(json.load(sys.stdin)), sys.stdout)
