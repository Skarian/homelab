"""Exercise the offsite guardrails without any provider or guest credentials."""

import json
import base64
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "platform"))
import gateway
import attach

MACHINE = "a" * 32


class Gateway(unittest.TestCase):
    @patch("gateway.run")
    def test_weekly_job_covers_all_namespaces_and_rechecks_old_points(self, run):
        job = {"id": "homelab", "store": "homelab", "schedule": "sat 13:00"}
        gateway.verification(lambda _: [])
        run.assert_called_once_with("proxmox-backup-manager", "verify-job", "create", "homelab",
                                    "--store", "homelab", "--schedule", "sat 13:00", "--outdated-after", "21")
        for change in ({}, {"outdated-after": 90}):
            run.reset_mock()
            gateway.verification(lambda _: [job | change])
            run.assert_called_once_with("proxmox-backup-manager", "verify-job", "update", "homelab",
                                        "--outdated-after", "21")
        run.reset_mock()
        for change in ({"outdated-after": 21}, {"outdated-after": 7}, {"ignore-verified": False}):
            gateway.verification(lambda _: [job | change])
        for change in ({"store": "other"}, {"ns": "first"}, {"max-depth": 0}, {"schedule": ""}):
            with self.assertRaises(ValueError):
                gateway.verification(lambda _: [job | change])
        run.assert_not_called()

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

    @patch("gateway.CONFIG")
    @patch("gateway.remote")
    @patch("gateway.run")
    def test_new_drive_grant_must_reach_original_writer_before_restarting(self, run, remote, config):
        original = ("[gdrive]\ntype = drive\nscope = drive.file\nclient_id = test\nclient_secret = test\n"
                    'token = {"refresh_token":"old"}\n')
        next_grant = original.replace("old", "new")
        config.exists.return_value = True
        run.return_value = original
        for unsafe, running in ((next_grant.replace("test", "changed"), []), (next_grant, ["verification"])):
            with self.assertRaises(ValueError):
                gateway.renew_drive(lambda _: running, unsafe, "a" * 26, MACHINE)
        remote.assert_not_called()
        run.return_value = "/tmp/grant"
        run.side_effect = lambda *args, **kw: original if "cat" in args else "/tmp/grant"
        remote.side_effect = ValueError("unrecognized marker")
        with self.assertRaises(ValueError):
            gateway.renew_drive(lambda _: [], next_grant, "a" * 26, MACHINE)
        self.assertFalse(any("stop" in c.args or "mv" in c.args for c in run.call_args_list))
        remote.side_effect = None
        gateway.renew_drive(lambda _: [], next_grant, "a" * 26, MACHINE)
        remote.assert_called_with("gdrive:homelab-vm-" + "a" * 26, "verify", True, MACHINE, config="/tmp/grant")
        self.assertEqual([c.args[1] for c in run.call_args_list if c.args[0] == "systemctl"], ["stop", "start"])

    @patch("gateway.run")
    def test_missing_remote_and_lost_marker_do_not_create_an_empty_store(self, run):
        for mode, attached in (("verify", True), ("verify", False), ("initialize", True), ("recover-fenced", False)):
            run.side_effect = subprocess.CalledProcessError(3, "lsjson")
            with self.assertRaises(subprocess.CalledProcessError):
                gateway.remote("root", mode, attached, MACHINE)
            run.assert_called_once()
            run.reset_mock()
        entries = [{"Name": "owner", "IsDir": False}, {"Name": "homelab", "IsDir": True}]
        for listing, owner in ((entries, "foreign"), (entries * 2, "root"), (entries[1:], "root")):
            run.side_effect = [json.dumps(listing), owner]
            with self.assertRaises(ValueError):
                gateway.remote("root", "verify", True, MACHINE)

    @patch("gateway.run")
    def test_existing_remote_content_requires_fenced_recovery(self, run):
        entries = [{"Name": "owner", "IsDir": False}, {"Name": "homelab", "IsDir": True},
                   {"Name": "writer", "IsDir": False}]
        listing = json.dumps(entries)
        for mode in ("verify", "initialize", "recover-fenced"):
            run.side_effect = [listing, "root", '[{"Name":"data"}]', "b"*32, "", MACHINE, listing]
            if mode == "recover-fenced":
                gateway.remote("root", mode, False, MACHINE)
                self.assertEqual(run.call_args_list[-3].args[-2:], ("rcat", "root/writer"))
            else:
                with self.assertRaises(ValueError):
                    gateway.remote("root", mode, False, MACHINE)
        for mode, attached in [("recover-fenced", False), ("verify", True)]:
            run.side_effect = [listing, "root", "[]"]
            with self.assertRaises(ValueError):
                gateway.remote("root", mode, attached, MACHINE)
        for mode in ("recover-fenced", "verify", "initialize"):
            run.side_effect = [listing, "root", '[{"Name":"data"}]', "b"*32]
            with self.assertRaisesRegex(ValueError, "Another machine"):
                gateway.remote("root", mode, True, MACHINE)
        run.side_effect = [listing, "root", '[{"Name":"data"}]', MACHINE]
        gateway.remote("root", "verify", True, MACHINE)

    @patch("attach.socket.gethostname", return_value="pve1")
    @patch("attach.fingerprint", return_value="vault-key")
    @patch("attach.endpoint")
    @patch("attach.run")
    def test_checked_history_before_attachment_and_during_timer(self, run, endpoint, *_):
        request = {"node": "pve1", "action": "attach", "key": base64.b64encode(b"fake").decode(),
                   "server": "backup.lab.test", "token": "current"}
        spec = {"type": "pbs", "server": request["server"], "port": 443, "datastore": "homelab",
                "username": "root@pam!pve1", "namespace": "pve1", "encryption-key": "vault-key"}
        with TemporaryDirectory() as directory, patch.object(attach, "PRIV", Path(directory)):
            endpoint.return_value = []
            for point in ({"fingerprint": "other"}, {}):
                run.return_value = json.dumps([{"fingerprint": "vault-key"}, point])
                with self.assertRaisesRegex(ValueError, "recovery key"):
                    attach.attach(request, Path(directory))
                self.assertEqual(run.call_args.args[1:3], ("snapshot", "list"))
            path = Path(directory, "homelab-pbs.pw")
            path.write_text("current")
            run.return_value = '[{"fingerprint":"vault-key"}]'
            endpoint.side_effect = [[{"storage": "homelab-pbs"}], spec, spec, {"active": True}]
            self.assertEqual(attach.attach(request, Path(directory), busy=True)["namespace"], "pve1")
            # The running backup has no size or key yet. A finished one still needs ours.
            run.return_value = '[{"fingerprint":"vault-key","size":9},{"size":null}]'
            endpoint.side_effect = [[{"storage": "homelab-pbs"}], spec, spec, {"active": True}]
            self.assertEqual(attach.attach(request, Path(directory), busy=True)["namespace"], "pve1")
            run.return_value = '[{"fingerprint":"other","size":9}]'
            endpoint.side_effect = [[{"storage": "homelab-pbs"}], spec]
            with self.assertRaisesRegex(ValueError, "recovery key"):
                attach.attach(request, Path(directory), busy=True)
            run.return_value = '[{"fingerprint":"vault-key"}]'
            endpoint.side_effect = [[{"storage": "homelab-pbs"}], spec]
            with self.assertRaisesRegex(ValueError, "during backup"):
                attach.attach({**request, "token": "new"}, Path(directory), busy=True)
            self.assertEqual(path.read_text(), "current")

    def test_writer_cannot_replace_an_unrecognized_token(self):
        owned = "homelab-" + "a" * 26
        previous = "homelab-" + "b" * 26
        request = {"node": "first", "action": "issue", "reservation": owned,
                   "generation": 2, "previous": previous + ":g1"}

        def api(path):
            self.assertEqual(path, "access/users/root@pam/token")
            return [{"tokenid": "root@pam!first", "comment": current}]

        for current in ("other", previous + ":g2", previous + ":g3"):
            with self.assertRaisesRegex(ValueError, "Unaccounted"):
                gateway.writer(api, request)
            with self.assertRaisesRegex(ValueError, "Unexpected backup generation"):
                gateway.writer(api, {**request, "previous": current})
            with self.assertRaisesRegex(ValueError, "retired"):
                gateway.writer(api, {**request, "action": "grant"})


if __name__ == "__main__":
    unittest.main()
