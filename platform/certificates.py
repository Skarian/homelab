"""Manage the native ACME profile on a single private PDM or PBS appliance."""

import base64
import json
import re
import socket
import ssl
import sys
import time
from urllib.parse import quote

from dashboard import Dashboard, require

DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory"
PROFILE = "homelab"


def wait(api, task):
    require(isinstance(task, str) and task.startswith("UPID:"), "Missing ACME task")
    endpoint = "nodes/localhost/tasks/" + quote(task, safe="") + "/status"
    deadline = time.monotonic() + 240
    last_failure = None
    status = "no response"
    while time.monotonic() < deadline:
        try:
            result = api(endpoint)
            status = result.get("status", "missing status")
        except (ConnectionError, TimeoutError, ssl.SSLError) as error:
            # A successful order reloads the TLS listener.
            last_failure = error
            result = {}
        if result.get("status") == "stopped":
            require(result.get("exitstatus") == "OK",
                    f"Native ACME task {task} failed. {result.get('exitstatus', 'Missing exit status')}")
            return
        time.sleep(2)
    raise TimeoutError(f"Native ACME task {task} did not finish within 240s. Last state {status}") from last_failure


def order(api, *request):
    # A dropped connection, or an account key the server rejects, passes on a new try.
    # Stop early enough for the caller, which allows six minutes in total.
    started = time.monotonic()
    for attempt in range(3):
        try:
            return wait(api, api(*request))
        except ValueError as error:
            if attempt == 2 or time.monotonic() - started > 60:
                raise
            print(f"{error}. Trying again.", file=sys.stderr)
            time.sleep(5)


def account(api, directory, contact, terms):
    if PROFILE not in {a["name"] for a in api("config/acme/account")}:
        require(contact and terms, "An ACME contact and accepted terms are required")
        order(api, "config/acme/account", "POST", {"name": PROFILE, "directory": directory,
                                                   "contact": contact, "tos_url": terms})
    entry = api("config/acme/account/" + PROFILE)
    # Let's Encrypt no longer retains contact addresses on all accounts.
    require(entry["directory"] == directory and entry["account"]["status"] == "valid"
            and entry["account"].get("contact") in (None, [], ["mailto:" + contact]), "Unexpected ACME account")


def plugin(api, provider, data):
    path = "config/acme/plugins"
    encoded = base64.b64encode(data.encode()).decode()
    if PROFILE not in {p["plugin"] for p in api(path)}:
        api(path, "POST", {"type": "dns", "id": PROFILE, "api": provider, "data": encoded})
    current = api(path + "/" + PROFILE)
    require(current["type"] == "dns" and current["api"] == provider and not current.get("disable"),
            "Unrecognized ACME plugin")
    if current["data"].strip() != data.strip():
        # A full deploy after a DNS token rotation must also repair renewal.
        require(provider == "cf" and data.splitlines()[0] in current["data"].splitlines(),
                "Unexpected ACME DNS zone")
        api(path + "/" + PROFILE, "PUT", {"data": encoded})
        require(api(path + "/" + PROFILE)["data"].strip() == data.strip(), "DNS update failed")


def certificate(dashboard, fqdn):
    api = dashboard.api
    path = "config/certificate" if dashboard.product == "PDM" else "nodes/localhost/config"
    expected = {"acme": "account=" + PROFILE, "acmedomain0": fqdn + ",plugin=" + PROFILE}
    current = {k: v for k, v in api(path).items() if k.startswith("acme")}
    if not current:
        api(path, "PUT", expected)
    else:
        require(current == expected, "Unexpected ACME domains")
    endpoint = "nodes/localhost/certificates/"
    # PDM returns an absolute path and DNS: prefix. PBS uses a basename and bare DNS names.
    filename = dashboard.cert if dashboard.product == "PDM" else "proxy.pem"
    cert, = [c for c in api(endpoint + "info") if c["filename"] == filename]
    if [name.removeprefix("DNS: ") for name in cert["san"]] != [fqdn]:
        require(cert["issuer"] == cert["subject"], "Refuse to replace an unrelated certificate")
        order(api, endpoint + "acme/certificate", "POST", {"force": False})
    elif cert["notafter"] <= time.time() + 21 * 86400:
        order(api, endpoint + "acme/certificate", "PUT", {"force": True})
    context = ssl.create_default_context()
    for attempt in range(10):
        try:
            with socket.create_connection(("127.0.0.1", dashboard.port), timeout=10) as sock:
                with context.wrap_socket(sock, server_hostname=fqdn) as tls:
                    remaining = ssl.cert_time_to_seconds(tls.getpeercert()["notAfter"]) - time.time()
                    require(remaining > 14 * 86400, "Dashboard certificate near expiry")
                    return
        except (ConnectionError, ssl.SSLError):
            if attempt == 9:
                raise
            time.sleep(2)


def configure(request):
    dashboard = Dashboard(request["role"])
    fqdn = request["fqdn"]
    name = "home" if dashboard.product == "PDM" else "backup"
    require(re.fullmatch(name + r"\.(?:[a-z0-9-]+\.)+[a-z]{2,}", fqdn), "Invalid dashboard name")
    zone, token = request["zone"], request["token"]
    require(re.fullmatch("[a-f0-9]{32}", zone) and re.fullmatch("[A-Za-z0-9_-]{24,256}", token),
            "Expected a scoped Cloudflare DNS token")
    require(re.fullmatch(r"https://letsencrypt\.org/documents/[A-Za-z0-9._-]+\.pdf", request["terms"]),
            "Supply the accepted Let's Encrypt subscriber agreement URL")
    dashboard.admin(request["password"])
    account(dashboard.api, DIRECTORY, request["contact"], request["terms"])
    plugin(dashboard.api, "cf", f"CF_Zone_ID={zone}\nCF_Token={token}\n")
    certificate(dashboard, fqdn)
    return {"name": fqdn}


if __name__ == "__main__":
    json.dump(configure(json.load(sys.stdin)), sys.stdout)
