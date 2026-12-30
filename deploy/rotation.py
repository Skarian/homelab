"""Authorize a single owner dispatch using its private, pending 1Password receipt."""

import json
import os
from pathlib import Path
import re
import sys

from diagnostics import report
from recovery import confirm, field, find, op, require


def authorize(env):
    vault = env["VAULT"]
    request = env.get("REQUEST", "")
    receipt = env.get("RECEIPT", "")
    marker = find(vault, "homelab-setup")
    state = {}
    if marker:
        item = op(vault, "get", marker, "--reveal")
        require(item["id"] == marker and item["title"] == "homelab-setup",
                "The setup receipt is in the wrong 1Password item")
        state = json.loads(field(item, "receipts")["value"])
    rotation = state.get("rotation")
    first = env.get("FIRST_DEPLOYMENT")
    if first:
        # This dispatch can only publish enrollment. Normal pushes stay off
        # until the owner CLI has verified the new Worker's closed gate.
        attempt = env.get("FIRST_ATTEMPT", "")
        activation = state.get("activation")
        require(re.fullmatch("[a-f0-9]{40}", first) and first == env["GITHUB_SHA"]
                and re.fullmatch("[a-f0-9]{24}", attempt) and not (rotation or request or receipt)
                and env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REF"] == "refs/heads/main"
                and env["GITHUB_ACTOR"] == env["GITHUB_REPOSITORY_OWNER"] and env["GITHUB_RUN_ATTEMPT"] == "1"
                and not env.get("LIVE_TEST") and not env.get("TRIAL") and env["BACKUP_SETUP"] == "verify",
                "First deployment must be an original owner dispatch on the approved commit")
        require(activation and not activation.get("completed") and activation["attempt"] == attempt
                and activation["revision"] == first and activation["binding"] == state["preflight"]["binding"]
                and state["target"] == {"repo": env["GITHUB_REPOSITORY"], "domain": env["DOMAIN"]}
                and state["binding"]["lab"] == item["vault"]["id"]
                and state["binding"]["recovery"] == env["RECOVERY_VAULT_ID"]
                and state["checks"]["production"]["passed"],
                "First deployment differs from the approved lab, vaults or preflight")
        hosts = json.loads(Path("hosts.json").read_text())
        require(list(hosts) == [activation["host"]] and hosts[activation["host"]]["generation"] == 1
                and hosts[activation["host"]].get("replace_generation") is None,
                "First deployment requires the one approved host at generation 1")
        return {}
    if not request:
        require(not receipt and (not rotation or rotation.get("deployment", {}).get("passed") or
                                 set(rotation["groups"]) <= {"staging", "certificate"}),
                "A credential rotation is unfinished. Resume it before deploying.")
        return {}
    require(re.fullmatch("[a-f0-9]{32}", request) and re.fullmatch("[a-f0-9]{24}", receipt),
            "Malformed rotation request or receipt ID")
    require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REF"] == "refs/heads/main"
            and env["GITHUB_ACTOR"] == env["GITHUB_REPOSITORY_OWNER"] and env["GITHUB_RUN_ATTEMPT"] == "1"
            and not env.get("TRIAL") and not env.get("LIVE_TEST") and env["BACKUP_SETUP"] == "verify",
            "Rotation must be an original dispatch by the repository owner on main")
    domain = env.get("DOMAIN") or Path("config/domain").read_text().strip()
    require(rotation and state["target"] == {"repo": env["GITHUB_REPOSITORY"], "domain": domain}
            and state["binding"]["lab"] == item["vault"]["id"]
            and state["binding"]["recovery"] == env["RECOVERY_VAULT_ID"]
            and state["checks"]["production"]["passed"] and state["checks"]["production"]["batch"] == request
            and rotation["id"] == request and set(rotation["groups"]) - {"staging", "certificate"}
            and (not rotation["deployment"].get("run") or
                 str(rotation["deployment"]["run"]) == env["GITHUB_RUN_ID"])
            and rotation["deployment"]["attempt"] == receipt and not rotation["deployment"].get("passed"),
            "Rotation request differs from the active setup receipt, lab or vault binding")
    return {"request": request, "platform": request if "platform" in rotation["groups"] else "",
            "drive": request if "drive" in rotation["groups"] else ""}


if __name__ == "__main__":
    try:
        path = Path(os.environ["ROTATION_ITEMS"])
        if sys.argv[1:] == ["authorize"]:
            result = authorize(os.environ)
            if result.get("platform"):
                path.touch(mode=0o600, exist_ok=False)
            with open(os.environ["GITHUB_OUTPUT"], "a") as output:
                for name, value in result.items():
                    print(f"{name}={value}", file=output)
        elif sys.argv[1:] == ["confirm"]:
            confirm(os.environ["RECOVERY_VAULT_ID"], os.environ["PLATFORM_ROTATION"], path)
        else:
            sys.exit("Expected authorize or confirm.")
    except Exception as exc:
        sys.exit(report("Credential rollout", exc, "Check 1Password access and resume with homelab credentials rotate."))
