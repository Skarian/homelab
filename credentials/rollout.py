"""Check what the protected jobs can read before retiring the old credentials."""

import hashlib
import json
import re
import secrets

from .github import Failed
from .local import authorize, check, guide
from .vault import METADATA


def workflow(lab, entry, name, label, inputs):
    if entry.get("passed"):
        return
    # Save the run ID before waiting. If the dispatch response was lost the
    # next invocation finds the job by its unique public, non-secret title.
    if "attempt" not in entry:
        entry["attempt"] = secrets.token_hex(12)
        lab.journal.save()
    title = label + " " + entry["attempt"]
    if "run" not in entry:
        previous = lab.github.find_dispatch(name, title)
        if previous:
            entry["run"] = previous
        else:
            entry["run"] = lab.github.dispatch({**inputs, "receipt": entry["attempt"]}, name)
        lab.journal.save()
    try:
        lab.github.wait(entry["run"], workflow=name, title=title)
    except Failed:
        entry["failed"] = entry.pop("run")
        del entry["attempt"]
        lab.journal.save()
        raise
    entry["passed"] = True
    lab.journal.save()


def verify_binding(lab, env, vault, schema):
    journal = lab.journal
    checks = journal.state.setdefault("checks", {})
    versions = {name: [vault.items[name]["id"], vault.items[name]["version"]] for name in schema}
    target = {"items": versions, "vault": vault.id, "environment": env.name, "repo": lab.github.repo,
              "domain": lab.domain}
    if env is lab.env:
        target["recovery"] = lab.recovery.id
    # Recheck the exact name that the workflows will resolve, including a
    # legacy staging vault being linked to its environment for the first time.
    fingerprint = hashlib.sha256(json.dumps([target, vault.name, env.secrets], sort_keys=True).encode()).hexdigest()
    batch = journal.state.get("rotation", {}).get("id")
    prior = checks.get(env.name, {})
    if prior.get("fingerprint") != fingerprint or (batch and batch != prior.get("batch")):
        checks[env.name] = {"fingerprint": fingerprint, "ticket": secrets.token_hex(16), "batch": batch}
        journal.save()
    entry = checks[env.name]
    vault.put(METADATA, {"homelab-check": json.dumps({**target, "ticket": entry["ticket"]}, sort_keys=True)})
    workflow(lab, entry, "credentials", "Credential check", {"target": env.name, "ticket": entry["ticket"]})


def dispatch(lab, rotation):
    from .wizard import LAB, STAGING
    if not rotation or lab.groups - {"staging", "certificate"}:
        verify_binding(lab, lab.env, lab.vault, LAB)
    if lab.stage:
        verify_binding(lab, lab.stage, lab.trial, STAGING)
    if rotation and lab.active and lab.groups - {"staging", "certificate"}:
        workflow(lab, rotation.setdefault("deployment", {}), "deploy", "Credential rollout",
                 {"credential_rotation": rotation["id"]})


def accounts(lab):
    for env in [lab.env] + ([lab.stage] if lab.stage else []):
        record = lab.journal.state.get("account-" + env.name, {})
        if not record.get("previous"):
            continue
        previous, current = record["previous"], record["label"]
        pattern = "homelab-" + env.name + "-[a-f0-9]{8}"
        check((previous == "legacy" or re.fullmatch(pattern, previous)) and re.fullmatch(pattern, current)
              and previous != current, "Review the service account names in 1Password.")
        guide("https://my.1password.com/developer-tools/infrastructure-secrets",
              f"Actions verified {current}. Retire only the previous {env.name} service account "
              f"({previous}) after checking for other consumers.")
        authorize("Has the previous service account been retired or verified as still needed elsewhere?")
        record.pop("previous")
        lab.journal.save()


def complete(lab, rotation):
    if lab.active and lab.groups - {"staging", "certificate"}:
        check(rotation["deployment"]["passed"], "Deployment verification is still pending.")
    if "cloudflare" in lab.groups:
        lab.cf.finalize(lab.journal)
    if "tailscale" in lab.groups:
        lab.tenant.finalize(lab.journal)
    if "github" in lab.groups and not rotation.get("pat"):
        guide("https://github.com/settings/personal-access-tokens",
              "The new dispatch grant passed. Revoke only the old enrollment token in GitHub.")
        authorize("Has the old dispatch token been retired?")
        rotation["pat"] = True
        lab.journal.save()
    accounts(lab)
    lab.journal.finish()
