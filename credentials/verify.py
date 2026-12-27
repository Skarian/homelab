"""Read-only proof inside Actions. Never log any CLI output or values."""

import json
import os
import re
import subprocess
import sys

from .cloudflare import IDENTIFIER
from .local import check, request
from .tailnet import verify_client
from .vault import METADATA, OP_ID, read_field
from .wizard import LAB, STAGING


def op(*args):
    return json.loads(subprocess.check_output(["op", *args, "--format=json"], stdin=subprocess.DEVNULL,
                                              stderr=subprocess.DEVNULL, timeout=60))


def providers(items, account, zone):
    """Use the exact credentials from Actions for read-only provider calls."""
    check(re.fullmatch(IDENTIFIER, account) and re.fullmatch(IDENTIFIER, zone), "Invalid provider account.")
    for title, key, endpoint in (
        ("cloudflare", "api-token", f"accounts/{account}/workers/scripts"),
        ("cloudflare", "api-token", f"accounts/{account}/r2/buckets/homelab-recovery"),
        ("cloudflare", "tunnels-token", f"accounts/{account}/cfd_tunnel?per_page=1"),
        ("dashboards", "dns-token", f"zones/{zone}/dns_records?per_page=1"),
    ):
        result = request("api.cloudflare.com", "/client/v4/" + endpoint,
                         bearer=read_field(items[title], key), reason="Cloudflare access failed.")
        check(result.get("success") is True, "Invalid Cloudflare credential.")
    for title in ("tailscale", "dashboards"):
        verify_client(read_field(items[title], "client-id"), read_field(items[title], "client-secret"))
    subprocess.run(["aws", "s3api", "list-objects-v2", "--bucket", "homelab-state", "--max-keys", "1",
                    "--no-paginate", "--endpoint-url", f"https://{account}.r2.cloudflarestorage.com"],
                   env={"PATH": os.environ["PATH"], "AWS_DEFAULT_REGION": "auto", "AWS_EC2_METADATA_DISABLED": "true",
                        "AWS_ACCESS_KEY_ID": read_field(items["terraform"], "access-key-id"),
                        "AWS_SECRET_ACCESS_KEY": read_field(items["terraform"], "secret-access-key")},
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90, check=True)


def verify():
    target = os.environ["TARGET"]
    ticket = os.environ["TICKET"]
    check(target in ("production", "staging") and re.fullmatch("[0-9a-f]{32}", ticket), "Invalid target.")
    name = os.environ["STAGING_VAULT" if target == "staging" else "VAULT"]
    check(name, "Missing environment vault binding.")
    vault = op("vault", "get", name)["id"]
    check(re.fullmatch(OP_ID, vault), "Invalid vault ID.")
    entry = op("item", "get", METADATA, "--vault", vault, "--reveal")
    proof = json.loads(read_field(entry, "homelab-check"))
    check(proof["ticket"] == ticket and proof["repo"] == os.environ["GITHUB_REPOSITORY"]
          and proof["domain"] == os.environ["LAB_DOMAIN"]
          and proof["environment"] == target and proof["vault"] == vault, "Wrong credentials.")
    allowed = {vault}
    if target == "production":
        recovery = os.environ["RECOVERY_VAULT_ID"]
        check(proof["recovery"] == recovery and re.fullmatch(OP_ID, recovery) and vault != recovery,
              "Wrong recovery vault.")
        allowed.add(recovery)
    check({v["id"] for v in op("vault", "list")} == allowed, "Wrong vaults.")
    schema = STAGING if target == "staging" else LAB
    check(set(proof["items"]) == schema.keys(), "Incomplete credential set.")
    items = {}
    for title, keys in schema.items():
        # Resolve by name, as load-secrets-action does. Compare against the
        # item ID and version the owner actually verified in the local session.
        item = op("item", "get", title, "--vault", vault, "--reveal")
        check([item["id"], item["version"]] == proof["items"][title] and item["title"] == title
              and item["vault"]["id"] == vault and item.get("state", "ACTIVE") == "ACTIVE"
              and all(read_field(item, k) for k in keys), "Unexpected item.")
        items[title] = item
    if target == "production":
        providers(items, os.environ["CLOUDFLARE_ACCOUNT_ID"], os.environ["CLOUDFLARE_ZONE_ID"])


if __name__ == "__main__":
    try:
        verify()
    except Exception:
        sys.exit("Check the environment, service account vaults, item versions and provider access with lab plan.")
    print("The protected job read the expected credential versions and vaults.")
