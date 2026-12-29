"""Exercise the actual deployment helpers with two fixed, non-deployable Logins."""

import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
from recovery import find, login, prepare, require
from diagnostics import report


def check():
    vault = os.environ["RECOVERY_VAULT_ID"]
    require(os.environ.get("OP_SERVICE_ACCOUNT_TOKEN") and re.fullmatch(r"[a-z0-9]{26}", vault),
            "Missing service account or invalid recovery vault ID")
    lab = subprocess.check_output(["op", "vault", "get", os.environ["VAULT"], "--format", "json"],
                                  stdin=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60)
    lab_id = json.loads(lab)["id"]
    require(re.fullmatch(r"[a-z0-9]{26}", lab_id) and lab_id != vault,
            "Expected separate valid lab and recovery vault IDs")
    title = "Homelab preflight.invalid reservation"
    fresh = find(vault, title) is None

    def exercise():
        # Dots are forbidden in host IDs. No machine or real provider uses these values.
        password = prepare({"preflight.invalid": {"generation": 1}}, vault)
        reservation = login(vault, title, "preflight", issue=lambda _: secrets.token_hex(16))
        return password, reservation

    require(exercise() == exercise(), "Two consecutive recovery login preparations returned different results")
    return fresh


if __name__ == "__main__":
    if sys.argv[1:] != ["--write-test-logins"]:
        sys.exit("Explicit recovery test required.")
    try:
        created = check()
    except Exception as exc:
        sys.exit(report("Recovery test", exc, "Check the two vaults, test Logins and service account permissions."))
    print("Both recovery test Logins verified and reused.")
    print("Proved creation and edit." if created else "Existing reservation. Fresh write access remains untested by this run.")
