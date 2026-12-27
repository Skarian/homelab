"""Join-key issuers and GitHub federation, authorized by the tailnet owner."""

import json
import re
from urllib.parse import quote, urlencode

from . import issuance
from .local import ROOT, check, decoded, guide, prompt, request, run


SLOTS = {
    "enrollment": ("tailscale", ["auth_keys", "devices:core:read"], ["tag:homelab", "tag:homelab-test"]),
    "appliances": ("dashboards", ["auth_keys"], ["tag:homelab-issuer"]),
}
CLIENT = ("client-id", "client-secret")
FEDERATION = {
    "production": ("TAILSCALE_FEDERATED_CLIENT_ID", "TAILSCALE_FEDERATED_AUDIENCE", "tag:ci"),
    "staging": ("STAGING_CLIENT_ID", "STAGING_AUDIENCE", "tag:backup-staging"),
}
HOST = "api.tailscale.com"


def verify_client(client, secret):
    result = request(HOST, "/api/v2/oauth/token", method="POST",
                     headers={"Content-Type": "application/x-www-form-urlencoded"},
                     data=urlencode({"client_id": client, "client_secret": secret,
                                     "grant_type": "client_credentials"}),
                     reason="Cannot authenticate a Tailscale issuer. Check the client or run lab rotate tailscale.")
    check(result.get("access_token"), "Tailscale returned no access token.")


class Tailnet:
    console = "https://login.tailscale.com/admin/settings/trust-credentials"

    def __init__(self, env):
        status = decoded(run("tailscale", "status", "--json"), "Unexpected tailscale status.")
        check(status.get("BackendState") == "Running" and status.get("CurrentTailnet"),
              "Connect the Tailscale app to the lab tailnet.")
        self.suffix = status["CurrentTailnet"]["MagicDNSSuffix"]
        self.node = status["Self"]["ID"]
        self.login = status.get("User", {}).get(str(status["Self"].get("UserID")), {}).get("LoginName", "")
        check(re.fullmatch(r"[a-z0-9-]+\.ts\.net", self.suffix) and
              (not env or env.get("PLATFORM_TAILNET") in ("", self.suffix)),
              "Select the configured MagicDNS tailnet in the Tailscale app.")
        self.token = None

    def api(self, path, *, method="GET", data=None):
        check(self.token, "Authorize Tailscale before managing trust credentials.")
        return request(HOST, "/api/v2/" + path, method=method, data=data, bearer=self.token,
                       accept=(200, 201, 204), reason="Tailscale refused the request. Check tags and administrative access.")

    def authorize(self, staging=False):
        if self.token:
            return
        print("Tailscale needs a temporary admin grant to manage trust credentials.")
        print("Use the following policy entries in the existing policy. Merge only missing entries. "
              "Keep any existing private rules and remove conflicting broad grants. "
              "Enable MagicDNS and HTTPS, and check that Tailscale Serve works.")
        if staging:
            print("Use the authorized tester's login in place of tester@example.org.")
        docs = ["operations.md"] + (["staging.md"] if staging else [])
        for file in docs:
            doc = (ROOT / "docs" / file).read_text(encoding="utf-8")
            for body in re.findall(r"```jsonc?\n(.*?)\n```", doc, re.S):
                if "tagOwners" in body:
                    print(body.replace("owner@example.com", self.login or "<owner login>"))
        print("  https://login.tailscale.com/admin/acls")
        guide("https://login.tailscale.com/admin/settings/keys", "Create an API access token for this setup "
              "with a one-day lifetime. It stays in memory. Revoke it when finished.")
        self.token = prompt("Temporary Tailscale API token (hidden)", hidden=True)
        check(re.fullmatch(r"tskey-api-[A-Za-z0-9_-]+", self.token), "Expected a Tailscale API access token.")
        device = self.api("device/" + quote(self.node, safe=""))
        check(device.get("nodeId") == self.node and device["name"].rstrip(".").endswith("." + self.suffix),
              "The temporary API grant cannot verify this device in the selected tailnet.")

    def lookup(self, name):
        rows = self.api("tailnet/-/keys?all=true")["keys"]
        ids = [row["id"] for row in rows if row.get("description") == name and not row.get("invalid")]
        check(len(ids) <= 1, "Duplicate Tailscale credential descriptions.")
        return ids[0] if ids else None

    def details(self, identifier):
        check(re.fullmatch(r"[A-Za-z0-9_-]+", identifier), "Invalid Tailscale credential identifier.")
        return self.api("tailnet/-/keys/" + identifier)

    def issue(self, slot, name):
        _, scopes, tags = SLOTS[slot]
        result = self.api("tailnet/-/keys", method="POST",
                          data={"keyType": "client", "scopes": scopes, "tags": tags, "description": name})
        details = self.details(result["id"])
        check(details["description"] == name and details["keyType"] == "client" and
              set(details["scopes"]) == set(scopes) and set(details["tags"]) == set(tags),
              "Unexpected Tailscale client rights.")
        verify_client(result["id"], result["key"])
        return result["id"], dict(zip(CLIENT, (result["id"], result["key"])))

    def retire(self, identifier):
        check(re.fullmatch(r"[A-Za-z0-9_-]+", identifier), "Unexpected Tailscale client ID.")
        self.api("tailnet/-/keys/" + identifier, method="DELETE")

    def federation(self, env):
        client, audience, tag = FEDERATION[env.name]
        spec = {"keyType": "federated", "issuer": "https://token.actions.githubusercontent.com",
                "subject": f"repo:{env.github.repo}:environment:{env.name}",
                "scopes": ["auth_keys"], "tags": [tag]}
        # One deterministic name lets us recover even after losing GitHub's response.
        label = "homelab-" + env.name + "-" + env.github.repo.replace("/", "-")
        identifier = env.get(client) or self.lookup(label)
        if not identifier:
            check(not env.get(audience), "Missing client ID for an existing Tailscale audience.")
            result = self.api("tailnet/-/keys", method="POST", data={**spec, "description": label})
            identifier = result["id"]
        actual = self.details(identifier)
        check(all(actual[k] == v for k, v in spec.items()) and not actual.get("invalid")
              and actual["audience"] and env.get(audience) in ("", actual["audience"]),
              f"Review Tailscale trust for {env.name}. Require exact issuer, repository, environment, scope and tag.")
        env.set_variable(client, identifier)
        env.set_variable(audience, actual["audience"])

    def apply(self, journal, env, staging=None, rotate=False):
        clients = [journal.vault.get(title, key) for title, _, _ in SLOTS.values() for key in CLIENT]
        targets = [env] + ([staging] if staging else [])
        saved = journal.state.setdefault("trust", {})

        def binding(target):
            return [target.get(k) for k in FEDERATION[target.name][:2]]

        if rotate or not all(clients) or any(not all(binding(e)) or saved.get(e.name) != binding(e) for e in targets):
            self.authorize(bool(staging))
            for target in targets:
                self.federation(target)
                saved[target.name] = binding(target)
            journal.save()
        for slot, (title, _, _) in SLOTS.items():
            issuance.issue(journal, self, slot, title, CLIENT, rotate)
        env.set_variable("PLATFORM_TAILNET", self.suffix)

    def finalize(self, journal):
        for slot, (title, _, _) in SLOTS.items():
            issuance.retire(journal, self, slot, title)
