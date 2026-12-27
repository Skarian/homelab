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


class NativeAPI(unittest.TestCase):
    def test_remote_failure_reports_only_script_and_line_numbers(self):
        code = r'''
import commission, subprocess
from pathlib import Path
from unittest.mock import patch
host = commission.Machine(Path("commission.py"), "test")
err = subprocess.CalledProcessError(1, "secret-command", stderr=(
    b'  File "<string>", line 93, in secret_helper\nValueError: secret-response\n'))
with patch.object(host, "python", side_effect=err):
    try:
        host.script("pve-access.py", action="verify", tokens=["secret-input"])
    except subprocess.CalledProcessError:
        pass
    else:
        raise AssertionError("failure was swallowed")
'''
        run = subprocess.run([sys.executable, "-B", "-c", code], cwd=ROOT / "deploy",
                             check=True, capture_output=True)
        self.assertEqual((run.stdout + run.stderr).replace(b"\r\n", b"\n"),
                         b"pve-access.py (verify) failed at lines 93\n")

    @patch("http.client.HTTPSConnection")
    @patch("ssl.SSLContext")
    @patch.object(dashboard.socket, "gethostname", return_value="backup")
    def test_native_get_queries_do_not_select_the_json_parser(self, _hostname, _context, connect):
        client = dashboard.Dashboard("backup")
        client.headers = {"Cookie": "test"}
        conn = connect.return_value
        conn.getresponse.return_value.status = 200
        conn.getresponse.return_value.read.return_value = b'{"data":[]}'
        path = "admin/datastore/homelab/snapshots?ns=second"
        client.api("access/acl", "PUT", {"path": "/"})
        self.assertEqual(conn.request.call_args.kwargs["headers"]["Content-Type"], "application/json")
        client.api(path)
        conn.request.assert_called_with("GET", "/api2/json/" + path, body=None, headers={"Cookie": "test"})


class Commission(unittest.TestCase):
    def test_both_openid_clients_survive_a_management_rebuild(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            cli = directory / "op"
            cli.write_text(CLI)
            cli.chmod(0o700)
            db = directory / "db.json"
            db.write_text("[]")
            code = """
from recovery import login
def client(role):
    return login('v'*26, f'Proxmox {role} OpenID client', 'homelab-'+role)
assert client('management')[1] != client('backup')[1]
"""
            for mode in ("", "readonly"):
                subprocess.run([sys.executable, "-B", "-c", code], cwd=directory, capture_output=True, check=True,
                               env={"PATH": f"{folder}:/usr/bin:/bin", "PYTHONPATH": str(ROOT / "deploy"),
                                    "MODE": mode, "OP_SERVICE_ACCOUNT_TOKEN": "fake"})
                if not mode:
                    first = db.read_bytes()
                self.assertEqual(db.read_bytes(), first)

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
def issue(reservation):
    assert reservation == "homelab-" + "a"*26
    from pathlib import Path
    with Path("issued").open("x"): pass
    return 'x'*36
_, value = recovery.login('v'*26, 'virtual', 'operations@pdm!agent', issue, '[a-z]{36}')
assert value == 'x'*36
"""
            for mode, success in [("interrupted", False), ("lost-edit", False),
                                  ("readonly", True), ("different", False)]:
                run = subprocess.run([sys.executable, "-B", "-c", code], cwd=directory, capture_output=True,
                                     env={"PATH": f"{folder}:/usr/bin:/bin", "PYTHONPATH": str(ROOT / "deploy"),
                                          "MODE": mode, "OP_SERVICE_ACCOUNT_TOKEN": "fake"})
                self.assertEqual(run.returncode == 0, success)
                self.assertNotIn(b"x"*36, run.stdout + run.stderr)
                self.assertNotIn(b"secret error text", run.stderr)
            self.assertEqual(len(json.loads(db.read_text())), 1)
            self.assertEqual(json.loads(db.read_text())[0]["vault"]["id"], VAULT)

    def test_issuer_retries_only_the_reserved_token(self):
        marker = "homelab-" + "a" * 26
        token = {"tokenid": dashboard.AGENT, "comment": marker}
        server = unittest.mock.Mock()
        server.api.side_effect = lambda path, *args: {
            "access/users": [{"userid": dashboard.AUDITOR, "comment": "homelab-platform"}],
            "access/users/operations@pdm/token": [token],
            "access/acl": [],
            "access/users/operations@pdm/token/agent": {"value": "fake"}
        }[path]
        with self.assertRaisesRegex(ValueError, "Unaccounted"):
            dashboard.reader(server, "homelab-" + "b" * 26)
        self.assertFalse(any("DELETE" in c.args for c in server.api.call_args_list))
        server.reset_mock()
        self.assertEqual(dashboard.reader(server, marker), {"value": "fake"})
        self.assertEqual([c.args[1] for c in server.api.call_args_list if len(c.args) > 1],
                         ["PUT", "DELETE", "POST"])

    def test_console_grant_is_limited_to_the_managed_pool(self):
        spec = importlib.util.spec_from_file_location("access", ROOT / "platform/pve-access.py")
        access = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(access)
        request = {"node": access.socket.gethostname().split(".")[0], "action": "prepare"}
        users = ["homelab-pdm@pve", "homelab-agent@pve"]
        roles = [{"roleid": "HomelabPower", "privs": "Sys.PowerMgmt,VM.PowerMgmt"},
                 {"roleid": "HomelabConsole", "privs": "VM.Console"}]
        pool = {"poolid": "homelab-console", "comment": "homelab-platform"}
        accounts = [{"userid": user, "enable": 1, "comment": "homelab-platform"} for user in users]
        acl = [{"ugid": user, "roleid": "PVEAuditor", "path": "/", "propagate": 1} for user in users]
        acl.append({"ugid": users[0], "roleid": "HomelabPower", "path": "/", "propagate": 1})
        with patch.object(access, "pve") as pve, patch.object(access.subprocess, "run") as run:
            member = {"type": "qemu", "vmid": 300}
            details = [dict(pool, members=[member])]
            pve.return_value = details
            self.assertEqual(access.console_paths(), {"/pool/homelab-console", "/vms/300"})
            pve.side_effect = [[pool], details, roles, accounts, acl]
            access.main(request)
            run.assert_called_once_with(["pveum", "acl", "modify", "/pool/homelab-console", "--users",
                                         users[0], "--roles", "HomelabConsole", "--propagate", "1"],
                                        check=True, timeout=45)
            run.reset_mock()
            grant = {"ugid": users[0], "roleid": "HomelabConsole", "path": "/pool/homelab-console", "propagate": 1}
            pve.side_effect = [[pool], details, roles, accounts, acl + [grant]]
            access.main(request)
            for responses in (
                [[pool], [dict(pool, comment="foreign")]],
                [[pool, dict(pool, poolid="homelab-console/nested")]],
                [[pool], details, [roles[0], dict(roles[1], privs="VM.Console,Sys.Console")]],
                [[pool], details, roles, accounts, acl + [dict(grant, path="/")]],
                [[pool], details, roles, accounts, acl + [grant, dict(grant, ugid=users[1])]],
            ):
                pve.side_effect = responses
                with self.assertRaises(ValueError):
                    access.main(request)
            for vmid in (9101, 9102, "9101"):
                pve.side_effect = [[pool], [dict(pool, members=[dict(member, vmid=vmid)])]]
                with self.assertRaises(ValueError):
                    access.main(request)
            run.assert_not_called()

    def test_pve_orphan_must_match_the_generation_and_vault_login(self):
        spec = importlib.util.spec_from_file_location("access", ROOT / "platform/pve-access.py")
        access = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(access)
        marker = "homelab-" + "a" * 26
        request = {"node": access.socket.gethostname().split(".")[0], "action": "issue",
                   "reservation": marker, "authid": "homelab-agent@pve!g2"}
        with patch.object(access, "pve") as pve:
            for got in ({"tokenid": "g1", "comment": marker}, {"tokenid": "g2", "comment": "unknown"}):
                pve.return_value = [got]
                with self.assertRaises(ValueError):
                    access.main(request)
                pve.assert_called_once_with("user", "token", "list", "homelab-agent@pve")
                pve.reset_mock()
            pve.side_effect = [[{"tokenid": "g2", "comment": marker}], None, {"value": "fake"}]
            self.assertEqual(access.main(request), {"value": "fake"})
            self.assertEqual([call.args[2] for call in pve.call_args_list], ["list", "delete", "add"])

    @patch.object(dashboard, "register")
    @patch.object(dashboard, "reader")
    @patch.object(dashboard, "Dashboard")
    def test_direct_status_required_even_for_cached_inventory(self, factory, reader, register):
        register.return_value = []
        status = {"node": "first", "status": "online"}
        responses = {"access/permissions": {"/resource": {"Resource.Audit": True}},
                     "resources/list?max-age=0": [{"remote": "first", "resources": [{"vmid": 100}]}],
                     "pve/remotes/first/nodes": [status]}
        factory.return_value.api.side_effect = responses.__getitem__
        request = {"password": "fake", "agent": "fake", "action": "configure", "remotes": {"first": {}}}
        self.assertEqual(dashboard.management(request), {"counts": {"first": 1}, "updated": []})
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
        existing = [{"id": "first", "type": "pve", "authid": remote["authid"],
                     "nodes": ["first.lab.test,fingerprint=test"]}]
        self.assertEqual(dashboard.register(lambda path: existing, {"first": remote}), [])
        with patch.object(dashboard, "Dashboard") as connect:
            api = connect.return_value.api
            api.return_value = existing
            self.assertEqual(dashboard.register(api, {"first": remote}, refresh=True), ["first"])
            self.assertEqual(api.call_args.args[0:2], ("remotes/remote/first", "PUT"))
            self.assertEqual(api.call_args.args[2]["token"], "fake")
        for auth in ("foreign@pve!token", "homelab-pdm@pve!g2"):
            def get(path):
                self.assertEqual(path, "remotes/remote")
                return [{"type": "pve", "id": "first", "authid": auth}]
            with self.assertRaises(ValueError):
                dashboard.register(get, {"first": remote})

    @patch.object(dashboard, "Dashboard")
    @patch.object(dashboard.subprocess, "run")
    @patch.object(dashboard.subprocess, "check_output", return_value="root:$hash:more")
    def test_console_replacement_requires_old_login_or_already_changed(self, shadow, change, connect):
        request = {"role": "backup", "action": "rotate", "previous": "a"*32, "password": "b"*32}
        verify = connect.return_value.admin
        self.assertEqual(dashboard.management(request), {"verified": "backup"})
        self.assertEqual([c.args[0] for c in verify.call_args_list], ["a"*32, "b"*32])
        change.assert_called_once_with(["chpasswd"], input="root:" + "b"*32 + "\n", text=True, check=True)
        change.reset_mock()
        verify.side_effect = [ValueError("previous"), None]
        dashboard.management(request)
        verify.side_effect = ValueError("unknown login")
        with self.assertRaises(ValueError):
            dashboard.management(request)
        shadow.return_value = "root:!:more"
        with self.assertRaisesRegex(ValueError, "locked"):
            dashboard.management(request)
        change.assert_not_called()


if __name__ == "__main__":
    unittest.main()
