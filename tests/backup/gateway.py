"""Exercise the offsite guardrails without any provider or guest credentials."""

import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "platform"))
import gateway


class Gateway(unittest.TestCase):
    def test_drive_requires_its_own_app_and_ignores_only_refreshed_access(self):
        base = """[gdrive]
type = drive
scope = drive.file
client_id = synthetic
client_secret = synthetic
token = {"access_token":"old","refresh_token":"constant"}
"""
        identity = gateway.drive_identity(base)
        self.assertEqual(gateway.drive_identity(base.replace("old", "new")), identity)
        self.assertNotEqual(gateway.drive_identity(base.replace("constant", "changed")), identity)
        for unsafe in (base.replace("drive.file", "drive"), base.replace("type = drive", "type = alias"),
                       base.replace("constant", ""), base + "[other]\ntype = local\n"):
            with self.assertRaises(ValueError):
                gateway.drive_identity(unsafe)

    @patch("gateway.run")
    def test_missing_remote_and_lost_marker_do_not_create_an_empty_store(self, run):
        for mode, attached in (("verify", True), ("verify", False), ("initialize", True), ("recover-fenced", False)):
            run.side_effect = subprocess.CalledProcessError(3, "lsjson")
            with self.assertRaises(subprocess.CalledProcessError):
                gateway.remote("root", mode, attached)
            run.assert_called_once()
            run.reset_mock()
        entries = [{"Name": "owner", "IsDir": False}, {"Name": "homelab", "IsDir": True}]
        for listing, owner in ((entries, "foreign"), (entries * 2, "root"), (entries[1:], "root")):
            run.side_effect = [json.dumps(listing), owner]
            with self.assertRaises(ValueError):
                gateway.remote("root", "verify", True)

    @patch("gateway.run")
    def test_existing_remote_content_requires_fenced_recovery(self, run):
        listing = json.dumps([{"Name": "owner", "IsDir": False}, {"Name": "homelab", "IsDir": True}])
        for mode in ("verify", "initialize", "recover-fenced"):
            run.side_effect = [listing, "root", '[{"Name":"data"}]']
            if mode == "recover-fenced":
                gateway.remote("root", mode, False)
            else:
                with self.assertRaises(ValueError):
                    gateway.remote("root", mode, False)
        run.side_effect = [listing, "root", "[]"]
        with self.assertRaises(ValueError):
            gateway.remote("root", "recover-fenced", False)

    def test_writer_cannot_replace_an_unrecognized_token(self):
        def api(path):
            self.assertEqual(path, "access/users/root@pam/token")
            return [{"tokenid": "root@pam!first", "comment": "other"}]
        with self.assertRaisesRegex(ValueError, "Unaccounted"):
            gateway.writer(api, {"node": "first", "action": "issue", "reservation": "homelab-" + "a" * 26})


if __name__ == "__main__":
    unittest.main()
