"""Commissioning must refuse a cached fleet or a missing token and must never leak it."""

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from recovery import CLI, VAULT

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("dashboard", ROOT / "platform/dashboard.py")
dashboard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dashboard)


class Commission(unittest.TestCase):
    def test_token_saved_through_stdin_and_reused_after_lost_reply(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            cli = directory / "op"
            cli.write_text(CLI)
            cli.chmod(0o700)
            db = directory / "db.json"
            db.write_text("[]")
            code = """
import recovery
def issue():
    from pathlib import Path
    with Path("issued").open("x"): pass
    return 'x'*36
_, value = recovery.login('v'*26, 'virtual', 'operations@pdm!agent', issue, '[a-z]{36}')
assert value == 'x'*36
"""
            for mode, success in [("interrupted", False), ("readonly", True), ("different", False)]:
                run = subprocess.run([sys.executable, "-B", "-c", code], cwd=directory, capture_output=True,
                                     env={"PATH": f"{folder}:/usr/bin:/bin", "PYTHONPATH": str(ROOT / "deploy"),
                                          "MODE": mode, "OP_SERVICE_ACCOUNT_TOKEN": "fake"})
                self.assertEqual(run.returncode == 0, success)
                self.assertNotIn(b"x"*36, run.stdout + run.stderr)
                self.assertNotIn(b"secret error text", run.stderr)
            self.assertEqual(len(json.loads(db.read_text())), 1)
            self.assertEqual(json.loads(db.read_text())[0]["vault"]["id"], VAULT)

    @patch.object(dashboard, "register")
    @patch.object(dashboard, "reader")
    @patch.object(dashboard, "Dashboard")
    def test_direct_status_required_even_for_cached_inventory(self, factory, reader, register):
        status = {"node": "first", "status": "online"}
        responses = {"access/permissions": {"/resource": {"Resource.Audit": True}},
                     "resources/list?max-age=0": [{"remote": "first", "resources": [{"vmid": 100}]}],
                     "pve/remotes/first/nodes": [status]}
        factory.return_value.api.side_effect = responses.__getitem__
        request = {"password": "fake", "agent": "fake", "action": "configure", "remotes": {"first": {}}}
        self.assertEqual(dashboard.management(request), {"first": 1})
        status["status"] = "offline"
        with self.assertRaisesRegex(ValueError, "online"):
            dashboard.management(request)
        status.update(node="another", status="online")
        with self.assertRaisesRegex(ValueError, "online"):
            dashboard.management(request)
        responses["access/permissions"]["/resource"]["Resource.PowerManagement"] = True
        with self.assertRaisesRegex(ValueError, "rights"):
            dashboard.management(request)

    def test_protect_remote_and_prevent_generation_rollback(self):
        remote = {"authid": "homelab-pdm@pve!g1", "address": "first.lab.test", "fingerprint": "test", "token": "fake"}
        for auth in ("foreign@pve!token", "homelab-pdm@pve!g2"):
            def get(path):
                self.assertEqual(path, "remotes/remote")
                return [{"type": "pve", "id": "first", "authid": auth}]
            with self.assertRaises(ValueError):
                dashboard.register(get, {"first": remote})


if __name__ == "__main__":
    unittest.main()
