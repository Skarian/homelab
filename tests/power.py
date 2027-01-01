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
    def test_cli_confirmation_format(self):
        self.assertEqual(power.confirmation(["first", "2", "202", "shutdown"], ["202:delphi:running"], 1700000000),
                         "1700000000-1252637b2da06575eede545c259eece2a162833cbe5be007f28a5963ccf2d590")

    @patch("power.time.sleep")
    def test_wait_for_new_process_after_reboot(self, sleep):
        request = ["first", "2", "202", "reboot"]
        api = Mock(side_effect=[VM, [], [], TASK, TimeoutError(), {"status": "running"},
                                OK, OFF, OK, VM, OK, {**VM, "pid": 26}])
        reserve = Mock()
        power.execute(api, request, confirm(request, "202:delphi:running"), reserve)
        reserve.assert_called_once()
        self.assertEqual(sleep.call_count, 4)
        self.assertEqual([c.args for c in api.call_args_list if len(c.args) == 2],
                         [("nodes/first/qemu/202/status/reboot", {"timeout": 100})])
        self.assertIn("UPID%3Afirst%3Aexample", api.call_args_list[4].args[0])

    @patch("power.time.sleep")
    def test_a_booting_vm_gets_time_to_hear_the_request_and_is_checked_again(self, sleep):
        request = ["first", "2", "202", "shutdown"]
        api = Mock(side_effect=[{**VM, "uptime": 10}, {**VM, "uptime": 91}, [], [], TASK, OK, OFF])
        power.execute(api, request, confirm(request, "202:delphi:running"), Mock())
        sleep.assert_called_once_with(80)
        api = Mock(side_effect=[{**VM, "uptime": 0}, OFF])
        with self.assertRaisesRegex(RuntimeError, "Wrong VM or power state"):
            power.execute(api, request, confirm(request, "202:delphi:running"), Mock())
        api = Mock(side_effect=[{**VM, "uptime": 500}, [], [], TASK, OK, OFF])
        power.execute(api, request, confirm(request, "202:delphi:running"), Mock())
        self.assertEqual([c.args[0] for c in sleep.call_args_list], [80, 90])

    def test_start_and_graceful_shutdown_only(self):
        for action, before, after in (("start", OFF, VM), ("shutdown", VM, OFF)):
            request = ["first", "2", "202", action]
            api = Mock(side_effect=[before, [], [], TASK, OK, after])
            power.execute(api, request, confirm(request, "202:delphi:" + before["status"]), Mock())
            self.assertEqual(api.call_args_list[3].args, ("nodes/first/qemu/202/status/" + action,
                                                                {} if action == "start" else {"timeout": 100}))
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
                power.execute(api, request, stamp, Mock())
            api.assert_called_once_with("nodes/first/qemu/202/status/current")

    def test_host_requires_all_affected_guests_including_containers(self):
        request = ["first", "2", "host", "shutdown"]
        rows = [[VM, {"template": 1}], [{"vmid": 206, "name": "helper", "status": "stopped"}]]
        rows.extend([{"onboot": 0}, {"onboot": 1}])
        api = Mock(side_effect=rows)
        with self.assertRaises(RuntimeError):
            power.execute(api, request, confirm(request, "202:delphi:running:onboot0"), Mock())
        self.assertEqual(api.call_count, 4)
        with self.assertRaisesRegex(RuntimeError, "inventory changed"):
            power.execute(Mock(side_effect=rows), request,
                          confirm(request, "206:helper:stopped:onboot0", "202:delphi:running:onboot0"), Mock())
        api = Mock(side_effect=[*rows, [], [], [], None])
        power.execute(api, request, confirm(request, "206:helper:stopped:onboot1", "202:delphi:running:onboot0"), Mock())
        api.assert_called_with("nodes/first/status", {"command": "shutdown"})

    def test_no_send_on_pending_edits_active_tasks_or_used_confirmation(self):
        request = ["first", "2", "202", "reboot"]
        stamp = confirm(request, "202:delphi:running")
        reserve = Mock(side_effect=RuntimeError("used"))
        for reads in (([{"pending": 0}],), ([{"delete": 1}],), ([], [{"type": "vzdump"}]),
                      ([], [{"type": "qmstart", "id": 202}]), ([], [])):
            api = Mock(side_effect=[VM, *reads])
            with self.assertRaises(RuntimeError) as result:
                power.execute(api, request, stamp, reserve)
            self.assertNotIsInstance(result.exception, power.PowerSent)
            self.assertTrue(all(len(c.args) == 1 for c in api.call_args_list))
        reserve.assert_called_once_with(int(stamp.partition("-")[0]))

    @patch("power.time.sleep")
    @patch("power.time.monotonic", side_effect=[0, 1, 601])
    def test_timeout_reports_last_known_state_without_reissuing(self, _clock, _sleep):
        request = ["first", "2", "202", "reboot"]
        api = Mock(side_effect=[VM, [], [], TASK, OK, OFF])
        with self.assertRaisesRegex(power.PowerSent, "Last state stopped, new process False"):
            power.execute(api, request, confirm(request, "202:delphi:running"), Mock())
        self.assertEqual(api.call_count, 6)

    def test_unknown_failed_or_foreign_tasks_never_retry(self):
        request = ["first", "2", "202", "shutdown"]
        for events in ([None], [TimeoutError()], ["UPID:other:example"], [TASK, {**OK, "exitstatus": "timeout"}]):
            api = Mock(side_effect=[VM, [], [], *events])
            with self.assertRaisesRegex(power.PowerSent, "may have accepted"):
                power.execute(api, request, confirm(request, "202:delphi:running"), Mock())
            self.assertEqual(api.call_count, len(events) + 3)

    def test_a_guest_that_missed_the_signal_is_asked_again(self):
        request = ["first", "2", "202", "reboot"]
        missed = {**OK, "exitstatus": "VM quit/powerdown failed - got timeout"}
        new = {**VM, "pid": 26}

        def run(*events):
            api = Mock(side_effect=[VM, [], [], *events])
            reserve = Mock()
            try:
                power.execute(api, request, confirm(request, "202:delphi:running"), reserve)
            finally:
                reserve.assert_called_once()
                self.sent = sum(len(c.args) == 2 for c in api.call_args_list)
        run(TASK, missed, VM, TASK, OK, new)
        self.assertEqual(self.sent, 2)
        with self.assertRaisesRegex(power.Ignored, "still running"):
            run(*[TASK, missed, VM] * power.STOP_TRIES)
        self.assertEqual(self.sent, power.STOP_TRIES)
        # Any other state after a timeout is not a VM that ignored the request.
        for after in (OFF, new, {**VM, "pid": None}):
            with self.assertRaisesRegex(power.PowerSent, "may have accepted"):
                run(TASK, missed, after)
            self.assertEqual(self.sent, 1)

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

    def test_real_execution_uses_one_enrollment_reservation_before_native_command(self):
        request = ["first", "2", "202", "shutdown"]
        stamp = confirm(request, "202:delphi:running")
        env = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main",
               "GITHUB_ACTOR": "owner", "GITHUB_REPOSITORY_OWNER": "owner", "GITHUB_RUN_ATTEMPT": "1",
               "NODE": "first", "GENERATION": "2", "TARGET": "202", "ACTION": "shutdown",
               "CONFIRM": stamp, "DEPLOY_TOKEN": "test", "DOMAIN": "lab.test", "RECOVERY_VAULT_ID": "v" * 26}
        record = {"name": "first", "generation": 2, "state": "verified"}
        get = io.BytesIO(json.dumps({"hosts": {"first": record}}).encode())
        post = io.BytesIO(b"reserved")
        get.status = post.status = 200
        api = Mock(side_effect=[VM, [], [], TASK, OK, OFF])
        with (patch.dict(os.environ, env, clear=True),
              patch.object(Path, "read_text", return_value='{"first":{"generation":2}}'),
              patch("power.http.client.HTTPSConnection") as factory,
              patch("power.recovery.find", return_value="a" * 26), patch("power.recovery.op"),
              patch("power.recovery.password", return_value="fake"), patch("power.api_for", return_value=api)):
            worker = factory.return_value
            worker.getresponse.side_effect = [get, post]
            power.run()
        self.assertEqual(worker.request.call_count, 2)
        self.assertEqual(worker.request.call_args.args, ("POST", "/power/first"))
        self.assertEqual(json.loads(worker.request.call_args.kwargs["body"]),
                         {"generation": 2, "issued": int(stamp.partition("-")[0])})
        self.assertEqual(api.call_args_list[3].args, ("nodes/first/qemu/202/status/shutdown", {"timeout": 100}))


if __name__ == "__main__":
    unittest.main()
