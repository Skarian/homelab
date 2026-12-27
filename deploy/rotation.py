"""Authorize a single owner dispatch using its private, pending 1Password receipt."""

import json
import os
from pathlib import Path
import re
import sys

from recovery import confirm, field, find, op, require


def authorize(env):
    vault = env["VAULT"]
    request = env.get("REQUEST", "")
    receipt = env.get("RECEIPT", "")
    marker = find(vault, "homelab-setup")
    state = {}
    if marker:
        item = op(vault, "get", marker, "--reveal")
        require(item["id"] == marker and item["title"] == "homelab-setup")
        state = json.loads(field(item, "receipts")["value"])
    rotation = state.get("rotation")
    if not request:
        require(not receipt and (not rotation or rotation.get("deployment", {}).get("passed") or
                                 set(rotation["groups"]) <= {"staging", "certificate"}))
        return {}
    require(re.fullmatch("[a-f0-9]{32}", request) and re.fullmatch("[a-f0-9]{24}", receipt))
    require(env["GITHUB_EVENT_NAME"] == "workflow_dispatch" and env["GITHUB_REF"] == "refs/heads/main"
            and env["GITHUB_ACTOR"] == env["GITHUB_REPOSITORY_OWNER"] and env["GITHUB_RUN_ATTEMPT"] == "1"
            and not env.get("TRIAL") and not env.get("LIVE_TEST") and env["BACKUP_SETUP"] == "verify")
    domain = env.get("DOMAIN") or Path("config/domain").read_text().strip()
    require(rotation and state["target"] == {"repo": env["GITHUB_REPOSITORY"], "domain": domain}
            and state["binding"]["lab"] == item["vault"]["id"]
            and state["binding"]["recovery"] == env["RECOVERY_VAULT_ID"]
            and state["checks"]["production"]["passed"] and state["checks"]["production"]["batch"] == request
            and rotation["id"] == request and set(rotation["groups"]) - {"staging", "certificate"}
            and (not rotation["deployment"].get("run") or
                 str(rotation["deployment"]["run"]) == env["GITHUB_RUN_ID"])
            and rotation["deployment"]["attempt"] == receipt and not rotation["deployment"].get("passed"))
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
    except Exception:
        sys.exit("Check 1Password access and resume any pending credential rollout with homelab credentials rotate.")
