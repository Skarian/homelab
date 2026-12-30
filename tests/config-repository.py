"""Exercise the pinned action against a new configuration repository with its own history."""

import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory


source = Path(__file__).resolve().parents[1]
action = source / ".github/actions/assemble/assemble.py"
starter = json.loads((source / "cli/dist/starter.json").read_text(encoding="utf-8"))


def git(*args, cwd=None):
    return subprocess.check_output(["git", *args], cwd=cwd, encoding="utf-8").strip()


def commit(message):
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message)


def prepare():
    assert not Path(".git").exists()
    git("init", "-q", "-b", "main")
    git("config", "core.autocrlf", "false")
    for path, content in starter["files"].items():
        dest = Path(path)
        dest.parent.mkdir(exist_ok=True, parents=True)
        with dest.open("x", encoding="utf-8", newline="\n") as out:
            out.write(content)
    git("add", "--", *starter["files"])
    commit("New configuration")
    host = Path("terraform/hosts/kitchen.tf")
    host.parent.mkdir()
    host.write_text("# only kitchen\n")
    git("add", "--", str(host))
    commit("Update one VM file")
    return git("rev-parse", "HEAD")


def verify(head):
    assert head == git("rev-parse", "HEAD") != starter["revision"]
    assert git("diff", "--name-only", "HEAD^", "HEAD") == "terraform/hosts/kitchen.tf"
    assert not git("diff", "--name-only") and not git("diff", "--cached", "--name-only")
    assert Path("hosts.json").read_bytes() == b"{}\n"
    assert Path("config/domain").read_bytes() == b"lab.invalid\n"
    assert list(Path("terraform/hosts").iterdir()) == [Path("terraform/hosts/kitchen.tf")]
    for path in ("deploy/hosts.sh", "proxmox/storage.sh", "tests/backup/pve/action.yml",
                 "config/production.sh", "config/validate-hosts.jq", "terraform/platform.tf",
                 "terraform/.terraform.lock.hcl", "cli/verify.mts", "enroll/package.json"):
        assert Path(path).is_file(), path
    if os.name != "nt":
        assert os.access("deploy/hosts.sh", os.X_OK)


def local():
    # Materialize only tracked automation paths. Local installs, credentials and
    # the maintainer's configuration are outside this test's inputs.
    module = runpy.run_path(str(action))
    with TemporaryDirectory() as folder:
        root = Path(folder)
        engine, lab = root / "upstream", root / "lab"
        files = git("ls-files", "-z", "--", *module["DIRECTORIES"], *module["FILES"], cwd=source)
        for path in files.strip("\0").split("\0"):
            dest = engine / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source / path, dest)
        for path in ("hosts.json", "config/domain", "config/tunnels.json", "terraform/placement.tf",
                     "terraform/hosts/foreign.tf", ".github/workflows/deploy.yml"):
            dest = engine / path
            dest.parent.mkdir(exist_ok=True, parents=True)
            dest.write_text("must stay upstream")
        lab.mkdir()
        before = Path.cwd()
        os.chdir(lab)
        try:
            head = prepare()
            module["check_pins"](starter["revision"])
            try:
                module["check_pins"]("0" * 40)
            except SystemExit as error:
                assert "same Homelab" in str(error)
            else:
                raise AssertionError("An inconsistent automation pin was accepted")
            reserved = Path("config/production.sh")
            reserved.write_text("collision")
            try:
                module["assemble"](engine, lab, False)
            except SystemExit as error:
                assert "Reserved" in str(error)
                assert reserved.read_text() == "collision" and not Path("deploy").exists()
            else:
                raise AssertionError("A conflicting automation file was replaced")
            reserved.unlink()
            module["assemble"](engine, lab, False)
            verify(head)
            iso = root / "distribution"
            iso.mkdir()
            module["assemble"](engine, iso, True)
            assert list(iso.iterdir()) == [iso / "installer"]
        finally:
            os.chdir(before)


if __name__ == "__main__":
    if sys.argv[1:] == ["--local"]:
        local()
    elif sys.argv[1:] == ["--prepare"] and os.environ.get("GITHUB_ACTIONS") == "true":
        print(prepare())
    elif sys.argv[1:] == ["--verify"]:
        verify(os.environ["FIXTURE_SHA"])
    else:
        sys.exit("Run with --local, --prepare or --verify")
