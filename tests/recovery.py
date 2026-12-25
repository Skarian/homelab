"""Exercise recovery issuance using a local CLI double with no 1Password access."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

VAULT = "v" * 26
HOST = {"first": {"generation": 1}}
CLI = '''#!/usr/bin/python3
import json, os, secrets, sys
from pathlib import Path
args = sys.argv[1:]
assert args[0] == "item" and args[args.index("--vault") + 1] == "v" * 26
assert os.environ["OP_SERVICE_ACCOUNT_TOKEN"] == "fake"
db = Path("db.json")
data = json.loads(db.read_text())
mode = os.environ["MODE"]
if args[1] == "list":
    assert "--include-archive" in args
    print(json.dumps(data))
elif args[1] == "create":
    if mode == "readonly":
        sys.exit("secret error text")
    if "-" in args:
        item = json.load(sys.stdin)
        assert item["category"] == "LOGIN" and item["fields"][1]["type"] == "CONCEALED"
        assert item["fields"][1]["value"] not in " ".join(args)
    else:
        user, = [a.removeprefix("username=") for a in args if a.startswith("username=")]
        assert "--generate-password=32,letters,digits" in args and user in ("root","homelab-management","homelab-backup")
        item = {"title":args[args.index("--title")+1], "category":"LOGIN",
                "fields":[{"id":"username", "value":user}, {"id":"password", "value":secrets.token_hex(16)}]}
    item.update(id=chr(97 + len(data))*26, vault={"id":"v"*26}, state="ACTIVE", version=1)
    data.append(item)
    db.write_text(json.dumps(data))
    if mode == "interrupted":
        sys.exit("secret error text")
    print(json.dumps(item))
elif args[1] == "edit":
    item = json.load(sys.stdin)
    assert item["id"] == args[2] and "--reveal" in args
    assert item["fields"][1]["value"] not in " ".join(args)
    if mode in ("readonly", "before-save"):
        sys.exit("secret error text")
    old = next(i for i in data if i["id"] == item["id"])
    assert old["version"] == item["version"] == 1
    assert old["fields"][1]["value"] == "pending:homelab"
    old.update(item, version=2)
    db.write_text(json.dumps(data))
    if mode == "lost-edit":
        sys.exit("secret error text")
    print(json.dumps(old))
elif args[1] == "get":
    assert "--reveal" in args and "--include-archive" not in args
    item = next(i for i in data if i["id"] == args[2])
    if mode == "different":
        item["fields"][1]["value"] = "B"*32
    print(json.dumps(item))
else:
    sys.exit(1)
'''


class Recovery(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.cwd = Path(directory.name)
        cli = self.cwd / "op"
        cli.write_text(CLI)
        cli.chmod(0o700)
        self.db = self.cwd / "db.json"
        self.db.write_text("[]")

    def issue(self, hosts=HOST, *, mode="", success=True, token="fake"):
        dest = self.cwd / "result"
        dest.unlink(missing_ok=True)
        script = Path(__file__).resolve().parents[1] / "deploy/recovery.py"
        result = subprocess.run(["python3", script, dest], cwd=self.cwd, text=True,
                                env={"OP_SERVICE_ACCOUNT_TOKEN": token, "RECOVERY_VAULT_ID": VAULT, "MODE": mode,
                                     "PATH": f"{self.cwd}:/usr/bin:/bin"},
                                input=json.dumps(hosts), capture_output=True)
        self.assertEqual(result.returncode == 0, success)
        self.assertEqual(dest.exists(), success)
        self.assertNotIn("secret", result.stderr)
        self.assertNotIn("PrivateFixture", result.stderr + result.stdout)
        if success:
            self.assertEqual(dest.stat().st_mode & 0o777, 0o600)
            self.assertNotIn("PrivateFixture", dest.read_text())
            return json.loads(dest.read_text())

    def test_lost_create_reply_reuses_login(self):
        self.issue(mode="interrupted", success=False)
        initial = self.issue()
        self.assertEqual(self.issue(), initial)
        item, = json.loads(self.db.read_text())
        del item["state"]
        self.db.write_text(json.dumps([item]))
        self.assertEqual(self.issue(), initial)
        self.assertRegex(initial["first"]["hash"], r"^\$6\$a{16}\$[./A-Za-z0-9]{86}$")
        newer = self.issue({"first": {"generation": 2}, "second": {"generation": 1}})
        self.assertEqual(newer["first"]["generation"], 2)
        self.assertEqual(len(json.loads(self.db.read_text())), 3)
        self.assertEqual(self.issue(), initial)

    def test_no_token_denied_write_and_bad_readback(self):
        self.issue(token="", success=False)
        self.issue(mode="readonly", success=False)
        self.issue(mode="different", success=False)

    def test_ambiguous_archived_or_modified(self):
        self.issue()
        item, = json.loads(self.db.read_text())
        for invalid in [[item, item], [dict(item, state="ARCHIVED")], [dict(item, category="PASSWORD")],
                        [dict(item, fields=[])], [dict(item, vault={"id": "other"})]]:
            self.db.write_text(json.dumps(invalid))
            self.issue(success=False)
            self.assertEqual(json.loads(self.db.read_text()), invalid)


if __name__ == "__main__":
    unittest.main()
