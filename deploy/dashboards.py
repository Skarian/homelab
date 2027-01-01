"""Join private appliances with one-use keys, then publish verified native HTTPS."""

import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
from urllib.parse import urlencode

from diagnostics import http_error, protect
from recovery import login, previous, require


ROLES = {"management": ("home", "tag:homelab-pdm"), "backup": ("backup", "tag:homelab-pbs")}


def one_use_key(tag):
    def post(path, headers, body):
        conn = http.client.HTTPSConnection("api.tailscale.com", timeout=30)
        try:
            conn.request("POST", "/api/v2/" + path, headers=headers, body=body)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raise http_error("POST Tailscale " + path + " for " + tag, response)
            return protect(json.load(response))
        finally:
            conn.close()

    form = urlencode({"grant_type": "client_credentials", "client_id": os.environ["PLATFORM_CLIENT_ID"],
                      "client_secret": os.environ["PLATFORM_CLIENT_SECRET"]})
    bearer = post("oauth/token", {"Content-Type": "application/x-www-form-urlencoded"}, form)["access_token"]
    headers = {"Authorization": "Bearer " + bearer, "Content-Type": "application/json"}
    create = {"reusable": False, "ephemeral": False, "preauthorized": True, "tags": [tag]}
    reply = post("tailnet/-/keys", headers,
                 json.dumps({"capabilities": {"devices": {"create": create}}, "expirySeconds": 600}))
    return reply["key"]


def connect(machine, role, domain, vault):
    prefix, tag = ROLES[role]
    fqdn = f"{prefix}.{domain}"
    suffix = os.environ["PLATFORM_TAILNET"]
    require(re.fullmatch(r"[a-z0-9-]+\.ts\.net", suffix), "Invalid PLATFORM_TAILNET suffix")
    _, password = login(vault, f"Proxmox {role} console")
    result = machine.script("certificates.py", role=role, fqdn=fqdn, password=password,
                            zone=os.environ["CLOUDFLARE_ZONE_ID"], token=os.environ["ACME_DNS_TOKEN"],
                            contact=os.environ["ACME_CONTACT"], terms=os.environ["ACME_TERMS"])
    require(result == {"name": fqdn}, f"The {role} certificate check did not confirm {fqdn}")
    network = machine.script("tailnet.py", role=role, suffix=suffix)
    if network == {"needs_login": True}:
        network = machine.script("tailnet.py", role=role, suffix=suffix, key=one_use_key(tag))
    address = ipaddress.ip_address(network["address"])
    require(address in ipaddress.ip_network("100.64.0.0/10"),
            f"{role} returned an address outside the Tailscale range")
    # The zone-wide deploy token stays on the runner. Do not export the vault
    # writer, Drive grant or network credentials to record management.
    env = {k: os.environ[k] for k in ("PATH", "HOME", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID")}
    env["HOMELAB_PRIVATE_LOG"] = "captured-stderr"
    subprocess.run(["bash", Path(__file__).with_name("dashboard-dns.sh"), fqdn, str(address)],
                   env=env, timeout=1800, check=True, stderr=subprocess.PIPE)


def single_sign_on(services, domain, vault):
    """Recover both client registrations from the vault without copying one to the other."""
    if "management" not in services:
        print("Management is stopped or outside this deployment. Login setup waits for a full Deploy.")
        return
    suffix = os.environ["PLATFORM_TAILNET"]
    owner = os.environ["DASHBOARD_OWNER"]
    require(re.fullmatch(r"[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}|[a-zA-Z0-9_.-]+@(?:github|passkey)", owner),
            "DASHBOARD_OWNER must be a Tailscale login, such as an email address or name@github")
    clients = {role: login(vault, f"Proxmox {role} OpenID client", f"homelab-{role}")[1] for role in ROLES}
    old = {role: previous(f"Proxmox {role} OpenID client") for role in ROLES}
    machine = services["management"]
    config = {"suffix": suffix, "domain": domain, "clients": clients}
    if any(old.values()):
        config["previous"] = {role: old[role] or clients[role] for role in ROLES}
    reply = machine.script("identity.py", **config)
    if reply == {"needs_login": True}:
        reply = machine.script("identity.py", **config, key=one_use_key("tag:homelab-idp"))
    require(reply == {"issuer": f"https://homelab-idp.{suffix}"},
            "The identity provider returned a different issuer URL")
    for role, service in services.items():
        _, password = login(vault, f"Proxmox {role} console")
        reply = service.script("identity.py", role=role, suffix=suffix, owner=owner,
                               secret=clients[role], password=password, previous=old[role])
        require(reply == {"realm": "tailscale"}, f"{role} did not confirm its Tailscale sign-in realm")
        print(f"Configured owner login for {role}. Automatic user creation is disabled.")
