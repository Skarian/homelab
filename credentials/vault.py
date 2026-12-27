"""Read only named lab items. Edit by stable ID, read back, and preserve unrelated fields."""

from copy import deepcopy
import json
import re
import secrets
import string

from .local import check, decoded, run


OP_ID = r"[a-z0-9]{26}"
PRIVATE = {"Private", "Personal", "Employee", "Shared"}
PUBLIC_FIELDS = {"email", "owner", "client-id", "public-key", "access-key-id"}
METADATA = "homelab-setup"


def password():
    return "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(48))


def op(*args, data=None):
    message = "1Password refused the operation. Check op whoami, vault permissions and CLI limits, then retry."
    raw = run("op", *args, "--format=json", data=data, reason=message)
    if args[:3] == ("item", "get", "-"):
        # CLI releases may emit one array or consecutive JSON documents.
        result = []
        try:
            while raw:
                value, end = json.JSONDecoder().raw_decode(raw)
                result.extend(value if isinstance(value, list) else [value])
                raw = raw[end:].lstrip()
        except ValueError:
            raise ValueError("Invalid 1Password batch response") from None
        return result
    return decoded(raw, message)


def field_for(item, label):
    matches = [f for f in item["fields"] if f.get("label") == label or f.get("id") == label]
    check(len(matches) <= 1 and (not matches or not matches[0].get("section")),
          f"Resolve the ambiguous or sectioned '{label}' field in 1Password.")
    return matches[0] if matches else None


def read_field(item, label):
    field = field_for(item, label) if item else None
    return (field or {}).get("value") or ""


def set_field(item, label, value):
    field = field_for(item, label)
    kind = "OTP" if label == "otp" else "STRING" if label in PUBLIC_FIELDS else "CONCEALED"
    if field is None:
        field = {"label": label, "type": kind}
        if label == "password":
            field.update(id="password", purpose="PASSWORD")
        item["fields"].append(field)
    check(value and isinstance(value, str), "Refusing a blank 1Password value.")
    check(kind == "STRING" or field.get("type") == kind, f"Check the type of the 1Password field '{label}'.")
    field["value"] = value


class Vault:
    def __init__(self, name, vaults, titles):
        check(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_. -]{0,79}", name)
              and name.strip() == name and name.casefold() not in {s.casefold() for s in PRIVATE},
              "Use a named, dedicated lab vault.")
        self.name, self.titles = name, set(titles)
        matches = [v for v in vaults if v["name"].casefold() == name.casefold()]
        check(len(matches) <= 1 and (not matches or matches[0]["name"] == name),
              f"Resolve duplicate vault names or casing for {name}.")
        self.id = matches[0]["id"] if matches else None
        self.items = {}
        if self.id and self.titles:
            self.load()

    def index(self):
        result = {}
        names = {t.casefold(): t for t in self.titles}
        check(re.fullmatch(OP_ID, self.id), "Invalid vault identity.")
        for row in op("item", "list", "--vault", self.id, "--include-archive"):
            title = names.get(row["title"].casefold())
            if title:
                check(title == row["title"] and title not in result and row.get("state", "ACTIVE") == "ACTIVE"
                      and re.fullmatch(OP_ID, row["id"]),
                      f"Resolve the duplicate, renamed or archived {self.name}/{title} before continuing.")
                result[title] = row["id"]
        return result

    def verify(self, title, item_id, item):
        check(item["id"] == item_id and item["vault"]["id"] == self.id and item["title"] == title
              and item.get("state", "ACTIVE") == "ACTIVE" and type(item["version"]) is int,
              f"Unexpected identity for {self.name}/{title}.")
        return item

    def fetch(self, title, item_id):
        return self.verify(title, item_id, op("item", "get", item_id, "--vault", self.id, "--reveal"))

    def load(self):
        # One scoped batch for all named entries, regardless of vault size.
        index = self.index()
        entries = op("item", "get", "-", "--vault", self.id, "--reveal",
                     data=[{"id": i, "vault": {"id": self.id}} for i in index.values()]) if index else []
        check(len(entries) == len(index) and {i["title"] for i in entries} == index.keys(),
              "The selected lab entries changed while reading the vault. Retry setup.")
        self.items = {i["title"]: self.verify(i["title"], index[i["title"]], i) for i in entries}

    def create(self):
        if self.id:
            return
        result = op("vault", "create", self.name, "--description", "Managed by homelab setup")
        self.id = result["id"]
        matches = [v["id"] for v in op("vault", "list") if v["name"].casefold() == self.name.casefold()]
        check(matches == [self.id] and not self.index(), "Check the newly created 1Password vault.")

    def get(self, title, label):
        check(title in self.titles, "Unknown vault entry.")
        return read_field(self.items.get(title), label)

    def put(self, title, values):
        check(title in self.titles and self.id and values, "Unexpected vault write.")
        old = self.items.get(title)
        changes = {k: v for k, v in values.items() if v != self.get(title, k)}
        if not changes:
            return False
        item = deepcopy(old) if old else {"category": "LOGIN", "title": title, "fields": []}
        # A template round trip would destroy attachments or passkeys.
        check(not item.get("files") and not item.get("passkeys") and
              not any(f.get("type") in ("FILE", "PASSKEY") for f in item["fields"]),
              f"Use a dedicated Login without attachments or passkeys for {title}.")
        for key, value in changes.items():
            set_field(item, key, value)
        if old:
            item_id = old["id"]
            check(self.fetch(title, item_id)["version"] == old["version"],
                  "Another process edited the vault. Retry against fresh values.")
            out = op("item", "edit", item_id, "--vault", self.id, "--reveal", data=item)
            check(out["id"] == item_id, "Unexpected item after edit.")
        else:
            check(title not in self.index(), "Another process created an item. Retry.")
            out = op("item", "create", "-", "--vault", self.id, "--reveal", data=item)
            item_id = out["id"]
            check(self.index().get(title) == item_id, "Cannot confirm a unique vault entry.")
        saved = self.fetch(title, item_id)
        check(all(read_field(saved, k) == v for k, v in values.items()),
              f"Readback failed for {title}. Check vault history before continuing.")
        self.items[title] = saved
        return True


class Journal:
    """Only receipts and identifiers. Secret values stay in their own Login items."""

    def __init__(self, vault, repo, domain):
        self.vault = vault
        self.target = {"repo": repo, "domain": domain}
        raw = vault.get(METADATA, "receipts")
        check(raw or METADATA not in vault.items, "The setup receipt is missing. Recover the original item.")
        self.state = decoded(raw, "Invalid setup receipt.") if raw else {"target": self.target}
        check(self.state["target"] == self.target, "This vault belongs to a different lab or repository.")

    def save(self):
        self.vault.put(METADATA, {"receipts": json.dumps(self.state, sort_keys=True, separators=(",", ":"))})

    def begin(self, groups, staging=False):
        existing = self.state.get("rotation")
        if existing:
            check(sorted(groups) == existing["groups"] and staging == existing["staging"],
                  "Resume the pending rotation with the same groups.")
            return existing
        self.state["rotation"] = {"id": secrets.token_hex(16), "groups": sorted(groups), "staging": staging}
        self.save()
        return self.state["rotation"]

    def finish(self):
        operation = self.state.pop("rotation")
        self.state["last"] = operation
        self.save()


def service_token(name, vault, recovery=None):
    args = ["service-account", "create", name, "--raw", "--vault", vault.name + ":read_items"]
    if recovery:
        args.extend(["--vault", recovery.name + ":read_items,write_items"])
    token = run("op", *args, reason="Check your account's permission to create service accounts.")
    check(re.fullmatch(r"ops_[a-zA-Z0-9_.=-]{25,}", token), "1Password did not return a service account token.")
    return token
