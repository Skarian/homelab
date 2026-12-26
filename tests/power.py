"""Test all command decisions without a live credential or network connection."""

import io
import json
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import power

VM = {"vmid": 202, "name": "delphi", "status": "running", "pid": 25}
OFF = {"vmid": 202, "name": "delphi", "status": "stopped"}
TASK = "UPID:first:example"
OK = {"status": "stopped", "exitstatus": "OK"}


def confirm(request, *guests):
    return power.confirmation(request, guests, int(time.time()))


class Power(unittest.TestCase):
    @patch("power.time.sleep")
    def test_wait_for_new_process_after_reboot(self, sleep):
        request = ["first", "2", "202", "reboot"]
        api = Mock(side_effect=[VM, TASK, {"status": "running"}, OK, OFF, OK, VM, OK, {**VM, "pid": 26}])
        power.execute(api, request, confirm(request, "202:delphi:running"))
        self.assertEqual(sleep.call_count, 3)
        self.assertEqual([c.args for c in api.call_args_list if len(c.args) == 2],
                         [("nodes/first/qemu/202/status/reboot", {})])
        self.assertIn("UPID%3Afirst%3Aexample", api.call_args_list[2].args[0])

    def test_start_and_graceful_shutdown_only(self):
        for action, before, after in (("start", OFF, VM), ("shutdown", VM, OFF)):
            request = ["first", "2", "202", action]
            api = Mock(side_effect=[before, TASK, OK, after])
            power.execute(api, request, confirm(request, "202:delphi:" + before["status"]))
            self.assertEqual(api.call_args_list[1].args, ("nodes/first/qemu/202/status/" + action, {}))
        for action, target in (("stop", "202"), ("start", "host"), ("delete", "202"), ("shutdown", "../")):
            with self.assertRaises(RuntimeError):
                power.validate("first", "2", target, action)

    def test_abort_before_command_for_changed_or_stale_target(self):
        request = ["first", "2", "202", "shutdown"]
        identity = "202:delphi:running"
        expected = confirm(request, identity)
        for vm, stamp in (({**VM, "vmid": 203}, expected), ({**VM, "name": "other"}, expected),
                          ({**VM, "lock": "backup"}, expected), (OFF, expected),
                          (VM, power.confirmation(request, [identity], int(time.time()) - 901)),
                          (VM, confirm(["first", "1", "202", "shutdown"], identity)),
                          (VM, confirm(["first", "2", "202", "reboot"], identity))):
            api = Mock(return_value=vm)
            with self.assertRaises(RuntimeError):
                power.execute(api, request, stamp)
            api.assert_called_once_with("nodes/first/qemu/202/status/current")

    def test_host_requires_all_affected_guests_including_containers(self):
        request = ["first", "2", "host", "shutdown"]
        rows = [[VM, {"template": 1}], [{"vmid": 206, "name": "helper", "status": "stopped"}]]
        api = Mock(side_effect=rows)
        with self.assertRaises(RuntimeError):
            power.execute(api, request, confirm(request, "202:delphi:running"))
        self.assertEqual(api.call_count, 2)
        api = Mock(side_effect=[*rows, None])
        power.execute(api, request, confirm(request, "206:helper:stopped", "202:delphi:running"))
        api.assert_called_with("nodes/first/status", {"command": "shutdown"})

    def test_unknown_failed_or_foreign_tasks_never_retry(self):
        request = ["first", "2", "202", "shutdown"]
        for events in ([VM, None], [VM, "UPID:other:example"], [VM, TASK, {**OK, "exitstatus": "timeout"}]):
            api = Mock(side_effect=events)
            with self.assertRaises(RuntimeError):
                power.execute(api, request, confirm(request, "202:delphi:running"))
            self.assertEqual(api.call_count, len(events))

    def test_refuse_reruns_branches_and_other_actors_before_looking_up_credentials(self):
        env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
               "GITHUB_ACTOR": "owner", "GITHUB_REPOSITORY_OWNER": "owner", "GITHUB_RUN_ATTEMPT": "1"}
        for key, value in (("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_ACTOR", "another"),
                           ("GITHUB_EVENT_NAME", "push"), ("GITHUB_REF", "refs/heads/other")):
            with patch.dict(os.environ, {**env, key: value}, clear=True), self.assertRaises(RuntimeError):
                power.run()
        with self.assertRaises(RuntimeError):
            power.api_for("first", "lab.test", {"address": "192.0.2.1"}, "fake")

    @patch.dict(os.environ, {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
                            "GITHUB_ACTOR": "owner", "GITHUB_REPOSITORY_OWNER": "owner", "GITHUB_RUN_ATTEMPT": "1",
                            "NODE": "first", "GENERATION": "2", "TARGET": "202", "ACTION": "shutdown",
                            "DEPLOY_TOKEN": "test", "DOMAIN": "lab.test", "RECOVERY_VAULT_ID": "v" * 26}, clear=True)
    @patch.object(Path, "read_text", return_value='{"first":{"generation":2}}')
    @patch("power.http.client.HTTPSConnection")
    @patch("power.recovery.find", return_value=None)
    def test_wrong_enrollment_cannot_reach_the_vault(self, find, factory, _file):
        expected = {"name": "first", "generation": 2, "state": "verified"}
        for change in ({"name": "other"}, {"generation": 1}, {"state": "joined"}, {}):
            response = io.BytesIO(json.dumps({"hosts": {"first": {**expected, **change}}}).encode())
            response.status = 200
            factory.return_value.getresponse.return_value = response
            with self.assertRaisesRegex(RuntimeError, "enrollment" if change else "power credential"):
                power.run()
            if change:
                find.assert_not_called()
        find.assert_called_once_with("v" * 26, "Proxmox first homelab-pdm@pve!g2")


if __name__ == "__main__":
    unittest.main()
