"""A protected deployment must use only the named owner's pending request."""

from copy import deepcopy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

# Load the same modules as the standalone deploy scripts, with shared helpers
# resolved from deploy/ as they are on the Actions runner.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import recovery
import rotation


def read_field(item, label):
    return next((f.get("value") for f in item["fields"] if f.get("label") == label), "")


class Passwords:
    def __init__(self):
        self.items, self.writes = {}, []
        self.lost = None

    def __call__(self, kind, action, *args, data=None):
        assert kind == "item"
        key = args[args.index("--vault") + 1]
        items = self.items.setdefault(key, {})
        if action == "list":
            return deepcopy(list(items.values()))
        if action == "get":
            return deepcopy(next(i for i in items.values() if args[0] in (i["title"], i["id"])))
        assert action in ("create", "edit")
        item = deepcopy(data)
        if action == "create":
            assert args[0] == "-"
            item.update(id=f"{len(items):026d}", vault={"id": key}, version=0)
        else:
            assert item["version"] == items[args[0]]["version"]
        item["version"] += 1
        for field in item["fields"]:
            field.setdefault("id", field["label"])
        items[item["id"]] = item
        self.writes.append((action, item["title"]))
        if item["title"] == self.lost:
            self.lost = None
            raise RuntimeError("Lost reply")
        return deepcopy(item)


VAULT, LAB, REQUEST = "b"*26, "a"*26, "1"*32
TITLE = "Proxmox example generation 1"


class Pending(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "ids"
        self.op = Passwords()
        self.environment = {"OP_SERVICE_ACCOUNT_TOKEN": "synthetic", "PLATFORM_ROTATION": REQUEST,
                            "ROTATION_ITEMS": str(self.path)}

        def operation(vault_id, *args, template=None):
            return self.op("item", *args, "--vault", vault_id, data=template)

        self.enterContext(patch.dict(os.environ, self.environment, clear=True))
        self.enterContext(patch.object(recovery, "op", new=operation))
        self.enterContext(patch.object(rotation, "op", new=operation))
        self.enterContext(patch.dict(recovery._previous, {}, clear=True))
        self.enterContext(patch.object(subprocess, "run", side_effect=AssertionError("unexpected subprocess")))

    def create(self, title=TITLE, user="root", value="a"*32):
        template = {"category": "LOGIN", "title": title, "fields": [
            {"label": "username", "type": "STRING", "value": user},
            {"label": "password", "type": "CONCEALED", "value": value}]}
        return self.op("item", "create", "-", "--vault", VAULT, data=template)["id"]

    def test_root_password_staged_until_verification_and_retried_after_partial_promotion(self):
        item_id = self.create()
        hosts = {"example": {"generation": 1}}
        with patch.object(recovery, "verifier", side_effect=lambda i, v: "hash" + v):
            roots = recovery.prepare(hosts, VAULT)
            self.assertEqual(roots, recovery.prepare(hosts, VAULT))
        item = self.op.items[VAULT][item_id]
        self.assertEqual(self.path.read_text().splitlines(), [item_id, item_id])
        self.assertEqual(read_field(item, "password"), "a"*32)
        candidate = read_field(item, recovery.NEXT)
        self.assertNotEqual(candidate, "a"*32)
        self.assertEqual(roots["example"], {"generation": 1, "hash": "hash" + candidate, "previous": "hash" + "a"*32})
        with self.assertRaises(ValueError):
            recovery.confirm(VAULT, "0"*32, self.path)
        self.op.lost = TITLE
        with self.assertRaisesRegex(RuntimeError, "Lost reply"):
            recovery.confirm(VAULT, REQUEST, self.path)
        writes = list(self.op.writes)
        recovery.confirm(VAULT, REQUEST, self.path)
        self.assertEqual(recovery.login(VAULT, TITLE), (item_id, candidate))
        self.assertEqual(self.op.writes, writes)
        self.assertFalse(read_field(self.op.items[VAULT][item_id], recovery.NEXT))

    def test_one_time_token_lost_response_and_encryption_key_exclusion(self):
        title = "Proxmox backup writer example " + "d"*32 + " g1"
        user = "root@pam!example"
        key = "Proxmox backup key example"
        creator = Mock(return_value="x"*32)
        agent = self.create(title, user)
        recovery_key = self.create(key, "example", "y"*100)
        before = deepcopy(self.op.items[VAULT][recovery_key])
        self.op.lost = title
        with self.assertRaises(RuntimeError):
            recovery.login(VAULT, title, user, creator)
        self.assertEqual(recovery.login(VAULT, title, user, creator), (agent, "x"*32))
        self.assertEqual(recovery.login(VAULT, key, "example", creator, r"[a-z]{100}"), (recovery_key, "y"*100))
        recovery.confirm(VAULT, REQUEST, self.path)
        creator.assert_called_once_with("homelab-" + agent)
        self.assertEqual(self.op.items[VAULT][recovery_key], before)
        self.assertNotIn(recovery_key, self.path.read_text())
        self.assertEqual(read_field(self.op.items[VAULT][agent], "password"), "x"*32)

    def test_other_rotations_or_missing_entries_cannot_reset_an_existing_login(self):
        self.create()
        recovery.login(VAULT, TITLE)
        with patch.dict(os.environ, {"PLATFORM_ROTATION": "b"*32}), self.assertRaises(ValueError):
            recovery.login(VAULT, TITLE)
        with self.assertRaises(ValueError):
            recovery.login(VAULT, TITLE + "missing")
        self.assertEqual(len(self.op.items[VAULT]), 1)

    @patch.object(Path, "read_text", return_value='{"first":{"generation":1}}')
    def test_first_install_needs_an_unfinished_approval_for_exactly_this_host_and_revision(self, inventory):
        revision = "d" * 40
        env = {"VAULT": LAB, "FIRST_DEPLOYMENT": revision, "GITHUB_SHA": revision, "FIRST_ATTEMPT": "2"*24,
               "RECOVERY_VAULT_ID": VAULT, "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
               "GITHUB_ACTOR": "owner", "GITHUB_REPOSITORY_OWNER": "owner", "GITHUB_RUN_ATTEMPT": "1",
               "DOMAIN": "lab.test", "GITHUB_REPOSITORY": "owner/lab", "BACKUP_SETUP": "verify"}
        with self.assertRaises(ValueError):
            rotation.authorize(env)
        state = {"target": {"repo": "owner/lab", "domain": "lab.test"}, "binding": {"lab": LAB, "recovery": VAULT},
                 "checks": {"production": {"passed": True}}, "preflight": {"binding": "approved"},
                 "activation": {"attempt": "2"*24, "revision": revision, "binding": "approved", "host": "first"}}
        item = self.op("item", "create", "-", "--vault", LAB, data={"category": "LOGIN", "title": "homelab-setup",
                       "fields": [{"label": "receipts", "type": "CONCEALED", "value": json.dumps(state)}]})
        self.assertEqual(rotation.authorize(env), {})
        for change in ({"GITHUB_ACTOR": "other"}, {"GITHUB_RUN_ATTEMPT": "2"}, {"GITHUB_REF": "refs/heads/test"},
                       {"GITHUB_EVENT_NAME": "push"}, {"GITHUB_SHA": "e"*40}, {"LIVE_TEST": "1"}, {"TRIAL": "x"},
                       {"BACKUP_SETUP": "initialize"}, {"FIRST_ATTEMPT": "3"*24}, {"REQUEST": "4"*32},
                       {"RECEIPT": "5"*24}, {"DOMAIN": "other.lab"}, {"RECOVERY_VAULT_ID": LAB}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                rotation.authorize({**env, **change})
        for body in ['{}', '{"other":{"generation":1}}', '{"first":{"generation":2}}',
                     '{"first":{"generation":1},"second":{"generation":1}}']:
            inventory.return_value = body
            with self.assertRaises(ValueError):
                rotation.authorize(env)
        inventory.return_value = '{"first":{"generation":1}}'
        state["activation"]["completed"] = True
        item["fields"][0]["value"] = json.dumps(state)
        self.op("item", "edit", item["id"], "--vault", LAB, data=item)
        with self.assertRaises(ValueError):
            rotation.authorize(env)

    def test_owner_main_receipt_and_terminal_state_are_all_required(self):
        env = {"VAULT": LAB, "REQUEST": REQUEST, "RECEIPT": "2"*24, "RECOVERY_VAULT_ID": VAULT, "GITHUB_RUN_ID": "123",
               "GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
               "GITHUB_ACTOR": "owner", "GITHUB_REPOSITORY_OWNER": "owner", "GITHUB_RUN_ATTEMPT": "1",
               "DOMAIN": "lab.test", "GITHUB_REPOSITORY": "owner/lab", "BACKUP_SETUP": "verify"}
        self.assertEqual(rotation.authorize({**env, "REQUEST": "", "RECEIPT": ""}), {})
        with self.assertRaises(ValueError):
            rotation.authorize(env)
        state = {"target": {"repo": "owner/lab", "domain": "lab.test"}, "binding": {"lab": LAB, "recovery": VAULT},
                 "checks": {"production": {"passed": True, "batch": REQUEST}},
                 "rotation": {"id": REQUEST, "groups": ["platform", "access"],
                              "deployment": {"attempt": "2"*24, "run": 123}}}
        item = {"category": "LOGIN", "title": "homelab-setup", "fields": [
            {"label": "receipts", "type": "CONCEALED", "value": json.dumps(state)}]}
        self.op("item", "create", "-", "--vault", LAB, data=item)
        self.assertEqual(rotation.authorize(env), {"request": REQUEST, "platform": REQUEST, "drive": ""})
        for change in ({"GITHUB_ACTOR": "other"}, {"GITHUB_RUN_ATTEMPT": "2"}, {"GITHUB_REF": "refs/heads/test"},
                       {"GITHUB_EVENT_NAME": "push"}, {"GITHUB_REPOSITORY": "other/lab"}, {"LIVE_TEST": "1"},
                       {"TRIAL": "x"}, {"BACKUP_SETUP": "recover-fenced"}, {"REQUEST": "", "RECEIPT": ""},
                       {"REQUEST": "3"*32}, {"RECEIPT": "4"*24}, {"DOMAIN": "other.lab"},
                       {"RECOVERY_VAULT_ID": LAB}, {"GITHUB_RUN_ID": "456"}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                rotation.authorize({**env, **change})
