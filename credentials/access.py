"""Owner decisions and local secret generation. No private SSH key is ever read."""

import base64
from pathlib import Path
import re
import secrets

from .local import authorize, check, file_input, prompt, request, run
from .vault import password


EMAIL = r"[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}"
TERMS = r"https://letsencrypt\.org/documents/[A-Za-z0-9._-]+\.pdf"
OTP = r"(?:otpauth://totp/[^?]*\?secret=)?[A-Za-z2-7]{32}"


def installer():
    secret = base64.b32encode(secrets.token_bytes(20)).decode("ascii")
    return "otpauth://totp/Homelab?secret=" + secret


def public_key():
    # Never guess which SSH identity to authorize for root recovery.
    options = sorted((Path.home() / ".ssh").glob("*.pub"))
    print("Select the public SSH key you control for emergency root access over the LAN.")
    for number, path in enumerate(options, 1):
        print(f"  {number}. {path.name}")
    value = prompt("Enter a number or press Enter to select another .pub file.") if options else ""
    if value:
        check(value.isdecimal() and 0 < int(value) <= len(options), "Select an existing public key.")
        path = options[int(value) - 1]
    else:
        path = file_input("Path to the recovery public key (.pub)", r".+\.pub")
    check(not path.is_symlink() and path.stat().st_size < 16384, "Select a regular public key file.")
    key = path.read_text(encoding="utf-8").strip()
    verify_key(key)
    return key


def verify_key(key):
    check(re.fullmatch(r"(?:ssh-(?:rsa|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-\S+@openssh.com) "
                       r"[A-Za-z0-9+/]+=*(?: [^\r\n]*)?", key), "Use a single OpenSSH public key.")
    fingerprint = run("ssh-keygen", "-lf", "-", data=key + "\n", reason="Invalid LAN recovery public key.")
    check(re.match(r"\d+ SHA256:[A-Za-z0-9+/]+ ", fingerprint), "Check the public key fingerprint.")
    print("  LAN recovery fingerprint", fingerprint.split()[1])


def owner(vault, tenant, env):
    login = vault.get("dashboards", "owner")
    if not login:
        login = tenant.login if re.fullmatch(EMAIL, tenant.login) else prompt("Exact Tailscale owner email")
        check(re.fullmatch(EMAIL, login), "Expected the owner's full email claim.")
        authorize(f"Use {login} for management administration and backup audit access when SSO is enabled?")
        vault.put("dashboards", {"owner": login})
    check(re.fullmatch(EMAIL, login), "Check the dashboard owner claim.")
    for title, purpose in (("dashboards", "certificate contact"), ("monitoring", "alert destination")):
        if not vault.get(title, "email"):
            contact = prompt(f"Email for {purpose} [Enter for {login}]") or login
            check(re.fullmatch(EMAIL, contact), "Enter a valid email address.")
            vault.put(title, {"email": contact})
    if not env.get("ACME_TERMS"):
        url = request("acme-v02.api.letsencrypt.org", "/directory",
                      reason="Could not read Let's Encrypt terms.")["meta"]["termsOfService"]
        check(re.fullmatch(TERMS, url), "Review the current Let's Encrypt subscriber agreement URL.")
        authorize(f"Accept the Let's Encrypt subscriber agreement at {url} for these dashboards?")
        env.set_variable("ACME_TERMS", url)
    if not vault.get("recovery", "public-key"):
        vault.put("recovery", {"public-key": public_key()})


def generate(journal, github, rotation):
    vault = journal.vault
    for title, key, factory, group in (
        ("deploy-token", "password", password, "access"),
        ("monitoring", "password", password, "access"),
        ("installer", "otp", installer, "access"),
        ("github", "actions-token", github.dispatch_token, "github"),
    ):
        changing = group in rotation.get("groups", ())
        if changing and vault.get(title, "homelab-rotation") == rotation["id"]:
            check(vault.get(title, key), f"Recover the rotated {title} from 1Password history.")
            continue
        if changing or not vault.get(title, key):
            values = {key: factory()}
            if changing:
                check(values[key] != vault.get(title, key), f"Provide a new {title} credential.")
                values["homelab-rotation"] = rotation["id"]
            vault.put(title, values)
