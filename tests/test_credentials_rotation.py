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

from credentials import local, vault
from deploy import recovery

with patch.dict(sys.modules, {"recovery": recovery}):
    from deploy import rotation

from test_credentials import Passwords


VAULT, LAB, REQUEST = "b"*26, "a"*26, "1"*32
TITLE = "Proxmox example generation 1"


class Pending(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "ids"
        self.op = Passwords()
        self.op("vault", "create", "example.test")
        self.op("vault", "create", "recovery")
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
        self.assertEqual(vault.read_field(item, "password"), "a"*32)
        candidate = vault.read_field(item, recovery.NEXT)
        self.assertNotEqual(candidate, "a"*32)
        self.assertEqual(roots["example"], {"generation": 1, "hash": "hash" + candidate, "previous": "hash" + "a"*32})
        with self.assertRaises(ValueError):
            recovery.confirm(VAULT, "0"*32, self.path)
        self.op.lost = TITLE
        with self.assertRaisesRegex(local.Stop, "Lost reply"):
            recovery.confirm(VAULT, REQUEST, self.path)
        writes = list(self.op.writes)
        recovery.confirm(VAULT, REQUEST, self.path)
        self.assertEqual(recovery.login(VAULT, TITLE), (item_id, candidate))
        self.assertEqual(self.op.writes, writes)
        self.assertFalse(vault.read_field(self.op.items[VAULT][item_id], recovery.NEXT))

    def test_one_time_token_lost_response_and_encryption_key_exclusion(self):
        title = "Proxmox backup writer example " + "d"*32 + " g1"
        user = "root@pam!example"
        key = "Proxmox backup key example"
        creator = Mock(return_value="x"*32)
        agent = self.create(title, user)
        recovery_key = self.create(key, "example", "y"*100)
        before = deepcopy(self.op.items[VAULT][recovery_key])
        self.op.lost = title
        with self.assertRaises(local.Stop):
            recovery.login(VAULT, title, user, creator)
        self.assertEqual(recovery.login(VAULT, title, user, creator), (agent, "x"*32))
        self.assertEqual(recovery.login(VAULT, key, "example", creator, r"[a-z]{100}"), (recovery_key, "y"*100))
        recovery.confirm(VAULT, REQUEST, self.path)
        creator.assert_called_once_with("homelab-" + agent)
        self.assertEqual(self.op.items[VAULT][recovery_key], before)
        self.assertNotIn(recovery_key, self.path.read_text())
        self.assertEqual(vault.read_field(self.op.items[VAULT][agent], "password"), "x"*32)

    def test_other_rotations_or_missing_entries_cannot_reset_an_existing_login(self):
        self.create()
        recovery.login(VAULT, TITLE)
        with patch.dict(os.environ, {"PLATFORM_ROTATION": "b"*32}), self.assertRaises(ValueError):
            recovery.login(VAULT, TITLE)
        with self.assertRaises(ValueError):
            recovery.login(VAULT, TITLE + "missing")
        self.assertEqual(len(self.op.items[VAULT]), 1)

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
        item = {"category": "LOGIN", "title": vault.METADATA, "fields": [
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


class VaultSafety(unittest.TestCase):
    def setUp(self):
        self.op = Passwords()
        self.op("vault", "create", "lab")
        self.enterContext(patch.object(vault, "op", new=self.op))
        self.lab = vault.Vault("lab", self.op.vaults, {"worker"})
        self.lab.put("worker", {"password": "a"*48, "unrelated": "preserve"})
        self.item = next(iter(self.op.items[LAB].values()))

    def test_optimistic_edit_and_non_managed_fields(self):
        self.lab.put("worker", {"password": "c"*48})
        self.assertEqual(self.lab.get("worker", "unrelated"), "preserve")
        self.assertEqual(self.lab.items["worker"]["id"], self.item["id"])
        self.op.items[LAB][self.item["id"]]["version"] += 1
        with self.assertRaisesRegex(local.Stop, "Another process"):
            self.lab.put("worker", {"password": "d"*48})

    def test_duplicates_archives_and_attachments_never_overwritten(self):
        for change in ({"state": "ARCHIVED"}, {"title": "Worker"}):
            with patch.dict(self.item, change), self.assertRaises(local.Stop):
                self.lab.load()
        with patch.dict(self.op.items[LAB], {"other": self.item}), self.assertRaises(local.Stop):
            self.lab.load()
        for key in ("files", "passkeys"):
            with patch.dict(self.lab.items["worker"], {key: ["entry"]}), self.assertRaises(local.Stop):
                self.lab.put("worker", {"password": "d"*48})

    def test_cli_failure_and_redirect_never_echo_provider_text(self):
        with patch.object(local, "executable", return_value=["fake"]), patch.object(subprocess, "run") as process:
            process.side_effect = subprocess.CalledProcessError(1, "op", stderr="PRIVATE")
            with self.assertRaises(local.Stop) as err:
                local.run("op", "item", "edit", "worker", data="SECRET")
            self.assertNotIn("PRIVATE", str(err.exception))
            self.assertEqual(process.call_args.kwargs["input"], b"SECRET")
            self.assertNotIn("SECRET", process.call_args.args[0])
        with patch.object(local.http.client, "HTTPSConnection") as client:
            client.return_value.getresponse.return_value.status = 307
            with self.assertRaisesRegex(local.Stop, "307"):
                local.request("api.github.com", "/", bearer="SECRET", reason="Redirect blocked")
            client.assert_called_once()
            with self.assertRaises(local.Stop):
                local.request("wrong.test", "/", bearer="SECRET", reason="Foreign provider")
            client.assert_called_once()
