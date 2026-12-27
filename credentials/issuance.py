"""Record a provider's one-time output before touching any dependent service."""

import json
import re
import secrets

from .local import authorize, check, decoded, guide, prompt


def issue(journal, provider, slot, title, fields, rotate=False):
    """A lost response can leave a named orphan. Never silently issue a second credential."""
    vault = journal.vault
    receipt = "homelab-" + slot
    raw = vault.get(title, receipt)
    prior = decoded(raw, "Check the token receipt in the lab vault.") if raw else {}
    existing = [vault.get(title, key) for key in fields]
    check(not any(existing) or all(existing), f"Restore the incomplete credential in {title} from vault history.")
    check(not prior or all(existing), f"Restore {slot} from vault history before changing it.")
    operation = journal.state["rotation"]["id"] if rotate else None
    reserved = journal.state.get("issuing", {})
    if all(existing) and (not rotate or prior.get("operation") == operation):
        if reserved.get(slot) and reserved[slot] == prior.get("name"):
            del reserved[slot]
            journal.save()
        return
    if slot not in reserved:
        reserved[slot] = f"homelab-{slot}-{secrets.token_hex(8)}"
        journal.state["issuing"] = reserved
        journal.save()
    name = reserved[slot]
    check(re.fullmatch("homelab-" + slot + "-[0-9a-f]{16}", name), "Invalid token reservation.")
    orphan = provider.lookup(name)
    if orphan:
        # This is only for an interrupted create whose one-time response
        # never reached the vault. Re-read after confirmation to avoid
        # invalidating a concurrent operator's successful handoff.
        check(orphan != prior.get("id") and name != prior.get("name"), "Existing token uses the reserved name.")
        authorize(f"The unused {slot} token {name} has no saved value. Revoke just that reservation and retry?")
        vault.load()
        check(vault.get(title, receipt) == raw and [vault.get(title, k) for k in fields] == existing
              and provider.lookup(name) == orphan, "Reservation changed. Rerun setup to reload the vault.")
        provider.retire(orphan)
        check(not provider.lookup(name), "Provider has not confirmed removal of the unused token.")
    identifier, values = provider.issue(slot, name)
    check(set(values) == set(fields) and all(values.values()), "Missing provider credential.")
    record = {"name": name, "id": identifier, "operation": operation}
    if rotate and all(existing):
        record["prior"] = {key: prior[key] for key in ("id", "name")} if prior else {"legacy": True}
    vault.put(title, {**values, receipt: json.dumps(record, sort_keys=True)})
    del reserved[slot]
    journal.save()


def retire(journal, provider, slot, title):
    """Only revoke an ID and label we issued, and only after successful rollout."""
    retired = journal.state["rotation"].setdefault("retired", [])
    if slot in retired:
        return
    key = "homelab-" + slot
    raw = journal.vault.get(title, key)
    if not raw:
        return
    record = decoded(raw, "Invalid credential receipt.")
    old = record.get("prior")
    if not old:
        return
    check(record["operation"] == journal.state["rotation"]["id"] and
          re.fullmatch("homelab-" + slot + "-[0-9a-f]{16}", record["name"]), "Unfinished token replacement.")
    check(provider.lookup(record["name"]) == record["id"], "Missing replacement credential.")
    if old.get("legacy"):
        guide(provider.console, f"The old {slot} credential predates setup. Verify its consumers and retire it "
              f"manually. Keep the NEW credential named {record['name']}.")
        check(prompt("Type retired once you have checked the old credential.") == "retired",
              "Retirement pending. Run lab rotate again to resume.")
    else:
        check(old["id"] != record["id"] and re.fullmatch("homelab-" + slot + "-[0-9a-f]{16}", old["name"]),
              "Unconfirmed token ownership.")
        identifier = provider.lookup(old["name"])
        if identifier:
            check(identifier == old["id"], "Unexpected credential with the old name.")
            provider.retire(identifier)
            check(not provider.lookup(old["name"]), "Provider did not confirm retirement.")
    retired.append(slot)
    journal.save()
