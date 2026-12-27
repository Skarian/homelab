"""Use the local Cloudflare CLI profile to mint narrow account tokens."""

import hashlib
import json
import re

from . import issuance, local
from .local import check, decoded, run


IDENTIFIER = r"[0-9a-f]{32}"
DOMAIN = r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}"
BUCKETS = {"homelab-recovery", "homelab-state"}
SLOTS = {
    "deploy": ("cloudflare", ("api-token",)),
    "tunnels": ("cloudflare", ("tunnels-token",)),
    "dns": ("dashboards", ("dns-token",)),
    "state": ("terraform", ("access-key-id", "secret-access-key")),
}


def cf(*args, account=None):
    reason = ("Cloudflare refused " + " ".join(args[:2]) +
              ". Check cf auth whoami, the account, API Token Provisioning, R2 and the approved scopes.")
    raw = run("cf", *args, env={"CLOUDFLARE_ACCOUNT_ID": account} if account else {}, reason=reason)
    result = decoded(raw, reason)
    if isinstance(result, dict) and "result" in result:
        paging = args[:2] == ("zones", "list") and "--page" in args
        check(result.get("success", True) and (paging or (result.get("result_info") or {}).get("total_pages", 1) <= 1),
              "Incomplete Cloudflare result. Check the selected account.")
        return result["result"]
    return result


def choose_domain():
    """Only use the owner's active zones. A fork's checked-in name is not a default."""
    zones = {}
    page = 1
    while True:
        rows = cf("zones", "list", "--status", "active", "--order", "name",
                  "--per-page", "50", "--page", str(page))
        check(isinstance(rows, list) and len(rows) <= 50, "Unexpected Cloudflare zone list.")
        for row in rows:
            if row["status"] != "active":
                continue
            name = row["name"]
            check(re.fullmatch(DOMAIN, name) and name not in zones and re.fullmatch(IDENTIFIER, row["id"]),
                  "Ambiguous or invalid Cloudflare zones. Check the selected cf profile.")
            zones[name] = row["id"]
        if len(rows) < 50:
            break
        page += 1
    check(zones, "No active Cloudflare domains. Add a zone or select another cf profile and rerun setup.")
    choices = sorted(zones)
    if len(choices) == 1:
        name = choices[0]
        print(f"  One active Cloudflare domain found  {name}")
    else:
        print("\nWhich Cloudflare domain should this lab use?")
        for number, name in enumerate(choices, 1):
            print(f"  {number}. {name}")
        name = local.prompt("Enter a number or the full domain name.").lower()
        if name.isdecimal() and len(name) <= len(str(len(choices))) and 1 <= int(name) <= len(choices):
            name = choices[int(name) - 1]
        check(name in zones, "Select one of the listed Cloudflare domains. No changes made.")
    return name, zones[name]


class Cloudflare:
    def __init__(self, domain, env):
        zones = cf("zones", "list", "--name", domain)
        check(len(zones) == 1 and zones[0]["name"] == domain and zones[0]["status"] == "active",
              "Choose a cf profile with exactly one active zone for the configured domain.")
        self.zone = zones[0]["id"]
        self.account = zones[0]["account"]["id"]
        self.console = f"https://dash.cloudflare.com/{self.account}/api-tokens"
        for key, value in (("CLOUDFLARE_ACCOUNT_ID", self.account), ("CLOUDFLARE_ZONE_ID", self.zone)):
            check(re.fullmatch(IDENTIFIER, value) and (not env or env.get(key) in ("", value)),
                  f"Cloudflare disagrees with {key}. Select the original account.")
        self.groups = cf("accounts", "tokens", "permission-groups", "list", account=self.account)
        self.missing = set()
        for bucket in sorted(BUCKETS):
            result = cf("r2", "buckets", "list", "--name-contains", bucket, account=self.account)
            rows = result["buckets"] if isinstance(result, dict) else result
            check(isinstance(rows, list), "Unexpected R2 bucket list.")
            if not any(row["name"] == bucket for row in rows):
                self.missing.add(bucket)

    def group(self, name):
        # Cloudflare labels write permissions Edit in some API versions.
        names = {name, name.removesuffix(" Write") + " Edit"} if name.endswith(" Write") else {name}
        ids = {g["id"] for g in self.groups if g["name"] in names}
        check(len(ids) == 1, f"The current Cloudflare profile needs the {name} permission.")
        return {"id": ids.pop()}

    def published(self):
        rows = cf("workers", "scripts", "search", "--name", "homelab-enroll", account=self.account)
        check(isinstance(rows, list) and all(row.get("script_name") for row in rows),
              "Cannot determine whether enrollment is already published.")
        return any(row["script_name"] == "homelab-enroll" for row in rows)

    def policies(self, slot):
        account = "com.cloudflare.api.account." + self.account
        zone = "com.cloudflare.api.account.zone." + self.zone
        bucket = f"com.cloudflare.edge.r2.bucket.{self.account}_default_"
        rules = {
            # The existing export and rehearsal paths use Wrangler and the
            # Cloudflare REST API. Bucket-scoped R2 permissions are S3-only.
            "deploy": [(account, ["Workers Scripts Write", "Workers R2 Storage Write"]),
                       (zone, ["Workers Routes Write", "DNS Write", "Zone Read"])],
            "tunnels": [(account, ["Cloudflare Tunnel Write"]), (zone, ["DNS Write"])],
            "dns": [(zone, ["DNS Write", "Zone Read"])],
            "state": [(bucket + "homelab-state", ["Workers R2 Storage Bucket Item Write"])],
        }
        return [{"effect": "allow", "resources": {resource: "*"},
                 "permission_groups": [self.group(g) for g in groups]} for resource, groups in rules[slot]]

    def lookup(self, name):
        tokens = cf("accounts", "tokens", "list", "--per-page", "100", account=self.account)
        check(isinstance(tokens, list) and len(tokens) < 100, "Cloudflare token list may be incomplete.")
        ids = [t["id"] for t in tokens if t["name"] == name]
        check(len(ids) <= 1, "Duplicate Cloudflare token names.")
        return ids[0] if ids else None

    def issue(self, slot, name):
        rules = self.policies(slot)
        result = cf("accounts", "tokens", "create", "--name", name, "--policies", json.dumps(rules),
                    account=self.account)
        identifier = result["id"]
        check(re.fullmatch(IDENTIFIER, identifier) and result.get("name") == name
              and result.get("status") == "active" and len(result["value"]) > 20,
              "Cloudflare did not return an active credential.")
        details = cf("accounts", "tokens", "get", identifier, account=self.account)

        def normalized(policies):
            return sorted((p["effect"], json.dumps(p["resources"], sort_keys=True),
                           sorted(g["id"] for g in p["permission_groups"])) for p in policies)

        check(details["name"] == name and normalized(details["policies"]) == normalized(rules),
              "Unexpected Cloudflare credential scope.")
        if slot == "state":
            # R2 uses the account token ID and the hex digest of its value.
            return identifier, {"access-key-id": identifier,
                                "secret-access-key": hashlib.sha256(result["value"].encode()).hexdigest()}
        return identifier, {SLOTS[slot][1][0]: result["value"]}

    def retire(self, identifier):
        check(re.fullmatch(IDENTIFIER, identifier), "Unexpected Cloudflare token ID.")
        cf("accounts", "tokens", "delete", identifier, "--force", account=self.account)

    def apply(self, journal, env, rotate=False):
        for bucket in sorted(self.missing):
            result = cf("r2", "buckets", "create", "--name", bucket, account=self.account)
            check(result["name"] == bucket, "R2 bucket creation unconfirmed.")
        for slot, (title, labels) in SLOTS.items():
            issuance.issue(journal, self, slot, title, labels, rotate)
        env.set_variable("CLOUDFLARE_ACCOUNT_ID", self.account)
        env.set_variable("CLOUDFLARE_ZONE_ID", self.zone)

    def finalize(self, journal):
        for slot, (title, _) in SLOTS.items():
            issuance.retire(journal, self, slot, title)
