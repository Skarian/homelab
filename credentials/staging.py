"""Separate staging credentials and private service. Never enable the workflow here."""

import base64
import ipaddress
import json
from pathlib import Path
import re
import ssl
import tempfile

from .access import EMAIL, TERMS
from .cloudflare import cf
from .local import check, executable, file_input, prompt, request, run
from .vault import password


def certificate(lab, domain, terms):
    host = "backup.staging." + domain
    if executable("lego"):
        choice = prompt(f"Enter to obtain a Let's Encrypt certificate for {host} using Cloudflare DNS, "
                        "or type import for your own certificate.")
        check(choice in ("", "import"), "Choose automatic issuance or import.")
        if not choice:
            current = request("acme-v02.api.letsencrypt.org", "/directory",
                              reason="Cannot check the current Let's Encrypt agreement.")["meta"]["termsOfService"]
            email = lab.get("dashboards", "email")
            check(re.fullmatch(TERMS, terms) and current == terms and re.fullmatch(EMAIL, email),
                  "Review the current ACME agreement and dashboard contact before issuing a certificate.")
            with tempfile.TemporaryDirectory(prefix="homelab-acme-") as directory:
                # v5 moved the global flags after the command. Never read a
                # local .lego.yml or write the account key into the checkout.
                version = re.search(r"\bv?([45])\.\d+\.", run("lego", "--version", cwd=directory))
                check(version, "Use lego 4 or 5, or import the dedicated certificate.")
                args = ["--accept-tos", "--email", email, "--path", directory, "--dns", "cloudflare", "-d", host]
                args.insert(0 if version[1] == "5" else len(args), "run")
                run("lego", *args, cwd=directory, timeout=600, env={"CF_DNS_API_TOKEN": lab.get("dashboards", "dns-token")},
                    reason="Certificate issuance failed. Check DNS, ACME limits and Cloudflare permissions.")
                location = Path(directory) / "certificates"
                return validate(host, location / (host + ".crt"), location / (host + ".key"))
    print(f"Use a trusted certificate dedicated to {host}. Select the PEM chain (leaf first) and its "
          "unencrypted private key from outside the checkout. Wildcards and shared certificates are refused.")
    chain = file_input("Path to the staging full chain PEM")
    key = file_input("Path to its matching key", private=True)
    return validate(host, chain, key)


def validate(host, chain, key):
    leaf = chain.read_text(encoding="ascii")
    check("PRIVATE KEY" not in leaf, "The staging chain must contain only certificates.")
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(chain, key, password="")
    reason = "The staging certificate needs a matching key, valid chain and at least six hours remaining."
    names = run("openssl", "x509", "-noout", "-ext", "subjectAltName", "-in", str(chain), reason=reason)
    check("".join(names.splitlines()[1:]).strip() == "DNS:" + host, "Use a single-name staging certificate.")
    run("openssl", "x509", "-noout", "-checkend", "21600", "-in", str(chain), reason=reason)
    run("openssl", "verify", "-purpose", "sslserver", "-verify_hostname", host, "-untrusted",
        str(chain), str(chain), reason=reason)
    return {"chain-base64": base64.b64encode(chain.read_bytes()).decode(),
            "key-base64": base64.b64encode(key.read_bytes()).decode()}


def service(tenant, env, zone, domain):
    name = "svc:backup-staging"
    address = env.get("STAGING_VIP")
    if not address or tenant.token:
        tenant.authorize(staging=True)
        path = "tailnet/-/vip-services"
        services = tenant.api(path)["vipServices"] or []
        if not any(s["name"] == name for s in services):
            check(not address, "Restore the missing Tailscale service and check its pinned address.")
            tenant.api(path + "/" + name, method="PUT", data={"name": name, "ports": ["tcp:443"]})
        entry = tenant.api(path + "/" + name)
        check(entry["name"] == name and entry["ports"] == ["tcp:443"], "Conflicting Tailscale staging service.")
        current, = [ip for ip in entry["addrs"] if ipaddress.ip_address(ip).version == 4]
        check(not address or address == current, "The Tailscale staging address changed. Check its ownership.")
        address = current
    check(ipaddress.ip_address(address) in ipaddress.ip_network("100.64.0.0/10"), "Invalid staging service address.")
    host = "backup.staging." + domain
    args = ("--zone", zone)

    def records():
        return cf("dns", "records", "list", *args, "--name-exact", host)

    if not records():
        cf("dns", "records", "create", *args, "--body",
           json.dumps({"name": host, "type": "A", "content": address, "proxied": False, "ttl": 60,
                       "comment": "homelab-staging"}))
    rows = records()
    check(len(rows) == 1 and rows[0]["name"] == host and rows[0]["type"] == "A" and
          rows[0]["content"] == address and rows[0]["proxied"] is False, "Conflicting staging DNS record.")
    env.set_variable("STAGING_VIP", address)


def configure(lab, rotation):
    vault, domain, env, tenant, zone = lab.trial, lab.domain, lab.stage, lab.tenant, lab.cf.zone
    service(tenant, env, zone, domain)
    groups = rotation.get("groups", [])
    for title, key, group in (("backup", "password", "staging"), ("tls", "key-base64", "certificate")):
        changing = group in groups and vault.get(title, "homelab-rotation") != rotation["id"]
        if changing or not vault.get(title, key) or title == "tls" and not vault.get(title, "chain-base64"):
            values = {"password": password()} if title == "backup" else certificate(
                lab.vault, domain, lab.env.get("ACME_TERMS"))
            if changing:
                check(values[key] != vault.get(title, key), f"Use a fresh {title} credential for staging.")
                values["homelab-rotation"] = rotation["id"]
            vault.put(title, values)
