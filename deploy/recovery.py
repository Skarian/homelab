"""Prepare 1Password-backed emergency logins in the serialized main deployment."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys


def require(condition):
    if not condition:
        raise ValueError("Ambiguous or invalid emergency login")


def op(vault, *args):
    # Never relay the CLI response or its error text to the job log.
    result = subprocess.run(["op", "item", *args, "--vault", vault, "--format", "json"],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60, check=True)
    return json.loads(result.stdout)


def find(vault, title):
    items = op(vault, "list", "--include-archive")
    require(isinstance(items, list))
    matches = [item for item in items if item["title"] == title]
    if not matches:
        return None
    # Fetch by ID without --include-archive below, even when list omits the active state.
    require(len(matches) == 1 and matches[0].get("state", "ACTIVE") == "ACTIVE")
    return matches[0]["id"]


def password(item, vault, title, item_id):
    require(item["id"] == item_id and item["vault"]["id"] == vault and item["title"] == title
            and item["category"] == "LOGIN" and item.get("state", "ACTIVE") == "ACTIVE")
    login = {field["id"]: field.get("value") for field in item["fields"]}
    require(login["username"] == "root" and re.fullmatch(r"[a-zA-Z0-9]{32}", login["password"]))
    return login["password"]


def prepare(hosts, vault):
    if hosts:
        require(re.fullmatch(r"[a-z0-9]{26}", vault) and os.environ.get("OP_SERVICE_ACCOUNT_TOKEN"))
    hashes = {}
    for host, machine in hosts.items():
        generation = machine["generation"]
        title = f"Proxmox {host} generation {generation}"
        item_id = find(vault, title)
        created = None
        if item_id is None:
            created = op(vault, "create", "--category=login", "--title", title,
                         "--generate-password=32,letters,digits", "--reveal", "username=root")
            item_id = find(vault, title)
            require(item_id == created["id"])
        require(re.fullmatch(r"[a-z0-9]{26}", item_id))
        item = op(vault, "get", item_id, "--reveal")
        value = password(item, vault, title, item_id)
        if created:
            require(value == password(created, vault, title, item_id))
        # A unique, stable salt lets a later run check the installed verifier without rotating it.
        hashed = subprocess.check_output(["openssl", "passwd", "-6", "-salt", item_id[:16], "-stdin"],
                                         input=value.encode(), env={"PATH": os.environ["PATH"]}).decode().strip()
        require(re.fullmatch(r"\$6\$[a-z0-9]{16}\$[./A-Za-z0-9]{86}", hashed))
        hashes[host] = {"generation": generation, "hash": hashed}
    return hashes


if __name__ == "__main__":
    try:
        data = prepare(json.load(sys.stdin), os.environ["RECOVERY_VAULT_ID"])
        os.umask(0o077)
        with Path(sys.argv[1]).open("x") as output:
            json.dump(data, output)
    except (KeyError, ValueError, TypeError, OSError, subprocess.SubprocessError):
        sys.exit("Cannot verify the emergency vault logins. Check vault access, duplicate or archived items and retry.")
