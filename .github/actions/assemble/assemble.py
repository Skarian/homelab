"""Run from the workflow's own action archive. Keep the caller's Git history intact."""

import os
from pathlib import Path
import re
import shutil
import subprocess

ENGINE = Path(__file__).resolve().parents[3]
DIRECTORIES = ("backups", "cli", "deploy", "enroll", "images", "installer", "maintenance",
               "platform", "proxmox", "tests")
FILES = ("config/production.sh", "config/validate-hosts.jq", "terraform/.terraform.lock.hcl",
         "terraform/backend.tf", "terraform/main.tf", "terraform/platform.tf",
         "terraform/provider.tf", "terraform/versions.tf")
CALLERS = {name + ".yml" for name in (
    "backup-test", "capacity", "credentials", "deploy", "enrollment", "inventory", "maintenance",
    "power", "preflight", "proposal", "restore", "staging", "staging-cleanup")}


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def git(*args):
    return subprocess.check_output(["git", *args], encoding="utf-8")


def check_pins(revision):
    # Also works with the sparse checkouts used in credential and installer jobs.
    require(re.fullmatch("[0-9a-f]{40}", revision), "Missing automation revision")
    prefix = "Skarian/homelab/.github/workflows/"
    found = set()
    for path in git("ls-tree", "-r", "-z", "--name-only", "HEAD", "--", ".github/workflows").split("\0"):
        if not path.endswith((".yml", ".yaml")):
            continue
        content = git("show", "HEAD:" + path)
        if prefix not in content:
            continue
        uses = re.findall(r"(?m)^\s*uses:\s*(\S+)", content)
        require(uses == [prefix + Path(path).name + "@" + revision],
                "Use the same Homelab automation commit in all caller workflows")
        found.add(Path(path).name)
    require(CALLERS <= found, "Missing Homelab caller workflows: " + ", ".join(sorted(CALLERS - found)))


def assemble(engine, root, installer_only):
    # Never overlay an owner directory wholesale. In particular do not bring along
    # an upstream inventory, domain, tunnel, placement, host VM files or .git.
    paths = ("installer",) if installer_only else (*DIRECTORIES, *FILES)
    for name in paths:
        src, dest = engine / name, root / name
        require(not dest.parent.is_symlink() and not dest.is_symlink() and not dest.exists(),
                f"Reserved automation path already exists: {name}")
        require(src.is_dir() if name in DIRECTORIES else src.is_file(), f"Missing automation: {name}")
    for name in paths:
        src, dest = engine / name, root / name
        if name in DIRECTORIES:
            shutil.copytree(src, dest)
        else:
            dest.parent.mkdir(exist_ok=True)
            shutil.copy2(src, dest)


if __name__ == "__main__":
    os.chdir(os.environ["GITHUB_WORKSPACE"])
    check_pins(os.environ["ENGINE_SHA"])
    assemble(ENGINE, Path.cwd(), os.environ["INSTALLER_ONLY"] == "true")
    with open(os.environ["GITHUB_ENV"], "a", encoding="utf-8") as env:
        print(f"HOMELAB_WORKFLOWS={ENGINE}/.github/workflows", file=env)
