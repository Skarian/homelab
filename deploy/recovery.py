"""Prepare 1Password-backed emergency logins in the serialized main deployment."""

import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys

from diagnostics import protect, report


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def op(vault, *args, template=None):
    # Never relay the CLI response or its error text to the job log.
    protect(template)
    try:
        # op takes even an empty pipe for a template and refuses to create an item.
        stdin = {"input": json.dumps(template).encode()} if template else {"stdin": subprocess.DEVNULL}
        result = subprocess.run(["op", "item", *args, "--vault", vault, "--format", "json"],
                                capture_output=True, timeout=60, check=True, **stdin)
        return protect(json.loads(result.stdout))
    except Exception as exc:
        exc.operation = "1Password item " + args[0]
        raise


def find(vault, title):
    items = op(vault, "list", "--include-archive")
    require(isinstance(items, list), "1Password returned an invalid item list")
    matches = [item for item in items if item["title"] == title]
    if not matches:
        return None
    # Fetch by ID without --include-archive below, even when list omits the active state.
    require(len(matches) == 1 and matches[0].get("state", "ACTIVE") == "ACTIVE",
            f"Expected one active login for {title}, found {len(matches)} matching items including archives")
    return matches[0]["id"]


def password(item, vault, title, item_id, username, pattern):
    require(item["id"] == item_id and item["vault"]["id"] == vault and item["title"] == title
            and item["category"] == "LOGIN" and item.get("state", "ACTIVE") == "ACTIVE",
            f"1Password returned a different, inactive or non-login item for {title}")
    login = {field["id"]: field.get("value") for field in item["fields"]}
    require(login["username"] == username and re.fullmatch(pattern, login["password"]),
            f"Check username and password format for {title}")
    return login["password"]


def field(item, label):
    choices = [f for f in item["fields"] if f.get("label") == label]
    require(len(choices) <= 1 and (not choices or choices[0]["type"] == "CONCEALED"),
            f"Expected one concealed field named {label} or no such field")
    return choices[0] if choices else None


def store(item, label, value):
    target = field(item, label)
    if not target:
        target = {"type": "CONCEALED", "label": label}
        item["fields"].append(target)
    target["value"] = value


def edit(vault, item):
    item_id = item["id"]
    require(not item.get("files") and not item.get("passkeys") and
            not any(f.get("type") in {"PASSKEY", "FILE"} for f in item["fields"]),
            "Login contains attachments or passkeys, refusing a template edit")
    current = op(vault, "get", item_id, "--reveal")
    require(current["version"] == item["version"] and current["title"] == item["title"] and
            current["vault"]["id"] == vault,
            "Login version, title or vault changed before the edit")
    op(vault, "edit", item_id, "--reveal", template=item)
    require(find(vault, item["title"]) == item_id, "Edited login could not be found under the original ID")
    return op(vault, "get", item_id, "--reveal")


REQUEST = "homelab-rotation"
NEXT = "homelab-next"
_previous = {}


def previous(title):
    return _previous.get(title) if os.environ.get("PLATFORM_ROTATION") else None


def stage(item, vault, title, username, issue, pattern, value):
    """Save a retryable replacement. Keep the old login until the rollout is verified."""
    rotation = os.environ["PLATFORM_ROTATION"]
    require(re.fullmatch("[a-f0-9]{32}", rotation) and os.environ.get("ROTATION_ITEMS"),
            "Invalid rotation ID or missing rotation journal path")
    item_id = item["id"]
    marker, candidate = field(item, REQUEST), field(item, NEXT)
    if marker and marker["value"] == rotation:
        if not candidate:  # Already confirmed on a previous attempt.
            return value
        replacement = candidate["value"]
    else:
        require(not candidate, f"An unconfirmed replacement already exists for {title}")
        # For one-time tokens the remote verifies the existing vault reservation
        # before reissuing. A lost reply can replace only that exact token.
        replacement = issue("homelab-" + item_id) if issue else secrets.token_hex(16)
        require(re.fullmatch(pattern, replacement) and replacement != value,
                f"Provider supplied a malformed or unchanged replacement for {title}")
        store(item, REQUEST, rotation)
        store(item, NEXT, replacement)
        saved = edit(vault, item)
        require(password(saved, vault, title, item_id, username, pattern) == value and
                field(saved, REQUEST)["value"] == rotation and field(saved, NEXT)["value"] == replacement,
                f"Could not verify the staged replacement and original login for {title}")
    require(re.fullmatch(pattern, replacement) and replacement != value,
            f"Stored replacement for {title} is malformed or unchanged")
    _previous[title] = value
    with Path(os.environ["ROTATION_ITEMS"]).open("a", encoding="ascii") as items:
        items.write(item_id + "\n")
    return replacement


def confirm(vault, rotation, path):
    """Promote only items touched by this verified run. The file contains IDs alone."""
    require(re.fullmatch("[a-f0-9]{32}", rotation) and re.fullmatch(r"[a-z0-9]{26}", vault),
            "Invalid rotation or recovery vault ID")
    for item_id in sorted(set(path.read_text(encoding="ascii").splitlines())):
        require(re.fullmatch(r"[a-z0-9]{26}", item_id), "Malformed item ID in rotation journal")
        item = op(vault, "get", item_id, "--reveal")
        require(item["id"] == item_id and item["vault"]["id"] == vault and item["category"] == "LOGIN"
                and not item["title"].startswith("Proxmox backup key ") and
                field(item, REQUEST)["value"] == rotation,
                "Rotation receipt does not match the vault login or targets a backup key")
        candidate = field(item, NEXT)
        if not candidate:
            continue
        require(re.fullmatch("[A-Za-z0-9_-]{24,128}", candidate["value"]),
                "Staged password has an invalid format")
        original, = [f for f in item["fields"] if f.get("id") == "password"]
        original["value"] = candidate["value"]
        item["fields"].remove(candidate)
        saved = edit(vault, item)
        require(not field(saved, NEXT) and field(saved, REQUEST)["value"] == rotation and
                [f["value"] for f in saved["fields"] if f.get("id") == "password"] == [candidate["value"]],
                "1Password did not confirm promotion of the staged password")


def login(vault, title, username="root", issue=None, pattern=r"[a-zA-Z0-9]{32}"):
    """Reserve each service login before asking the provider for a one-time value."""
    require(re.fullmatch(r"[a-z0-9]{26}", vault) and os.environ.get("OP_SERVICE_ACCOUNT_TOKEN"),
            "Missing 1Password service account or invalid recovery vault ID")
    item_id = find(vault, title)
    created = None
    pending = "pending:homelab"
    accepted = f"(?:{pattern}|{pending})" if issue else pattern
    if item_id is None:
        require(not os.environ.get("PLATFORM_ROTATION"), f"Cannot rotate a missing login for {title}")
        if issue is None:
            created = op(vault, "create", "--category=login", "--title", title,
                         "--generate-password=32,letters,digits", "--reveal", "username=" + username)
        else:
            template = {"category": "LOGIN", "title": title, "fields": [
                {"id": "username", "label": "username", "type": "STRING", "purpose": "USERNAME", "value": username},
                {"id": "password", "label": "password", "type": "CONCEALED", "purpose": "PASSWORD", "value": pending}]}
            created = op(vault, "create", "-", "--reveal", template=template)
        item_id = find(vault, title)
        require(item_id == created["id"], f"New 1Password item for {title} could not be verified by ID")
    require(re.fullmatch(r"[a-z0-9]{26}", item_id), f"Invalid 1Password item ID for {title}")
    item = op(vault, "get", item_id, "--reveal")
    value = password(item, vault, title, item_id, username, accepted)
    if created:
        require(value == password(created, vault, title, item_id, username, accepted),
                f"Readback for {title} differs from the login just created")
    if issue and value == pending:
        # The serialized deploy may recover only a token bearing this reservation's ID.
        # A deleted/recreated login has another ID. Never replace its predecessor.
        require(item["version"] == 1, f"Pending credential for {title} was edited after reservation")
        issued = issue("homelab-" + item_id)
        require(re.fullmatch(pattern, issued), f"Provider returned an invalid credential for {title}")
        field, = [f for f in item["fields"] if f["id"] == "password"]
        field["value"] = issued
        op(vault, "edit", item_id, "--reveal", template=item)
        require(find(vault, title) == item_id, f"Credential for {title} changed identity during issuance")
        value = password(op(vault, "get", item_id, "--reveal"), vault, title, item_id, username, pattern)
        require(value == issued, f"1Password readback differs from the issued credential for {title}")
    elif (os.environ.get("PLATFORM_ROTATION") and title.startswith("Proxmox ")
          and not title.startswith("Proxmox backup key ") and not created):
        value = stage(item, vault, title, username, issue, pattern, value)
    return item_id, value


def verifier(item_id, value):
    # A stable salt permits checking both sides of an interrupted password change.
    hashed = subprocess.check_output(["openssl", "passwd", "-6", "-salt", item_id[:16], "-stdin"],
                                     input=value.encode(), env={"PATH": os.environ["PATH"]}).decode().strip()
    require(re.fullmatch(r"\$6\$[a-z0-9]{16}\$[./A-Za-z0-9]{86}", hashed),
            "OpenSSL returned a malformed root password hash")
    return hashed


def prepare(hosts, vault):
    hashes = {}
    for host, machine in hosts.items():
        generation = machine["generation"]
        title = f"Proxmox {host} generation {generation}"
        item_id, value = login(vault, title)
        hashes[host] = {"generation": generation, "hash": verifier(item_id, value)}
        if previous(title):
            hashes[host]["previous"] = verifier(item_id, previous(title))
    return hashes


if __name__ == "__main__":
    try:
        data = prepare(json.load(sys.stdin), os.environ["RECOVERY_VAULT_ID"])
        os.umask(0o077)
        with Path(sys.argv[1]).open("x") as output:
            json.dump(data, output)
    except Exception as exc:
        sys.exit(report("Prepare emergency logins", exc, "Check vault access and duplicate or archived items."))
