"""A failed or ambiguous backup never authorizes a Terraform delete."""
from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "deploy"), str(ROOT / "backups/vm")]
import backup
import retire

POINT = "vm/302/2026-12-23T02:32:41Z"
VM = {"name": "delphi", "node_name": "first", "vm_id": 302}
REQUEST = {"name": "delphi", "node": "first", "vmid": 302}
REMOVAL = {"mode": "managed", "type": "proxmox_virtual_environment_vm",
           "change": {"actions": ["delete"], "before": VM, "after": None}}
PLAN = {"resource_changes": [REMOVAL]}
ENV = {"LAB_VM_BACKUP": "true", "GITHUB_REF": "refs/heads/main", "HOMELAB_NODE": "first",
       "HOMELAB_GENERATION": "1", "DOMAIN": "lab.test", "DEPLOY_TOKEN": "only-on-runner",
       "GITHUB_SHA": "a" * 40, "GITHUB_RUN_ID": "456"}
HOST = {"hosts": {"first": {"name": "first", "state": "verified", "generation": 1,
                            "backup": {"kind": "vm", "writerReady": True}}}}
CONFIG = {"namespace": "first", "storage": "homelab-pbs", "recovery_fingerprint": "key"}
START = {"upid": "UPID:1", "type": "qmstart"}
LIVE = {"name": "delphi", "digest": "same", "scsi0": "homelab:vm-302-disk-0,size=20G",
        "meta": "creation-qemu=11.0.0,ctime=1798719267"}
# The first write after a Proxmox update adds to meta, also during a backup.
UPDATED = {**LIVE, "digest": "new", "meta": LIVE["meta"] + ",rtime=1798721653773,uid=k3nqqalj62kjienf63s2"}
CAPTURED = {**REQUEST, "snapshot": POINT, "settings": backup.settings(LIVE), "starts": ["UPID:1"]}


class Retirement(unittest.TestCase):
    @patch("backup.socket.gethostname", return_value="first.lab.test")
    @patch("backup.get")
    @patch("backup.repository", return_value=({}, "key"))
    @patch("backup.backup", return_value=POINT)
    @patch("backup.subprocess.run")
    def test_graceful_stop_then_covered_point(self, run, capture, repository, get, hostname):
        get.side_effect = [LIVE, [{"name": "current"}], [], {"status": "running"}, {"status": "stopped"},
                           UPDATED, [START, {"upid": "UPID:2", "type": "vzdump"}], {"status": "stopped"}]
        self.assertEqual(backup.retire(CONFIG, REQUEST), {key: CAPTURED[key] for key in ("snapshot", "settings", "starts")})
        self.assertEqual(run.call_args.args[0], ["qm", "shutdown", "302", "--timeout", "180"])
        capture.assert_called_once_with("/nodes/first", "homelab-pbs", "first", {}, "key", 302, backup.RETIRE_SECONDS)
        get.side_effect = [LIVE, [], [], {"status": "running"}, {"status": "running"}]
        with self.assertRaisesRegex(RuntimeError, "still running"):
            backup.retire(CONFIG, REQUEST)
        capture.assert_called_once()

    @patch("backup.socket.gethostname", return_value="first")
    @patch("backup.get")
    def test_recheck_refuses_a_started_or_changed_vm(self, get, hostname):
        stopped = {"status": "stopped"}
        get.side_effect = [LIVE, stopped, [START]]
        backup.unchanged(CAPTURED)
        get.side_effect = [UPDATED, stopped, [START]]
        backup.unchanged(CAPTURED)
        for replies in ([LIVE, {"status": "running"}], [{**LIVE, "cores": 4}, stopped, [START]],
                        [{**LIVE, "lock": "backup"}, stopped, [START]],
                        # Started and stopped again after the final point.
                        [LIVE, stopped, [START, {"upid": "UPID:9", "type": "qmstart"}]]):
            get.side_effect = replies
            with self.assertRaisesRegex(RuntimeError, "VM 302 was started or changed"):
                backup.unchanged(CAPTURED)

    @patch("backup.socket.gethostname", return_value="first")
    @patch("backup.get")
    @patch("backup.subprocess.run")
    def test_identity_protection_and_coverage_precede_shutdown(self, run, get, hostname):
        for changes in [{"name": "other"}, {"template": 1}, {"lock": "backup"}, {"protection": 1},
                        {"tags": "foo;homelab-platform"}, {"scsi0": "homelab:disk,backup=0"},
                        {"args": "-cpu host"}, {"hookscript": "local:snippets/x"}, {"cicustom": "user=local:snippets/x"},
                        {"ide2": "local:iso/debian.iso,media=cdrom"}]:
            get.return_value = {**LIVE, **changes}
            with self.assertRaises(RuntimeError):
                backup.retire(CONFIG, REQUEST)
        get.side_effect = [LIVE, [{"name": "before-upgrade"}]]
        with self.assertRaisesRegex(RuntimeError, "local snapshots"):
            backup.retire(CONFIG, REQUEST)
        for changes in [{"vmid": 9101}, {"node": "other"}, {"vmid": 9002}]:
            with self.assertRaises(RuntimeError):
                backup.retire(CONFIG, {**REQUEST, **changes})
        run.assert_not_called()

    def test_not_a_replacement_or_wrong_target(self):
        self.assertEqual(retire.targets(PLAN, "first"), [REQUEST])
        for change in [{**REMOVAL["change"], "actions": ["delete", "create"]},
                       {**REMOVAL["change"], "before": {**VM, "node_name": "second"}}]:
            with self.assertRaises(ValueError):
                retire.targets({"resource_changes": [{**REMOVAL, "change": change}]}, "first")

    @patch.dict(os.environ, ENV, clear=True)
    @patch.object(Path, "read_text", return_value=json.dumps(PLAN))
    @patch("retire.enrollment")
    @patch("retire.confirm")
    @patch("retire.capture", return_value=CAPTURED)
    @patch("retire.subprocess.run")
    def test_saved_plan_and_separate_history(self, tf, capture, confirm, api, read):
        api.return_value = HOST
        tf.side_effect = lambda *args, **kwargs: confirm.assert_called_once_with([CAPTURED])
        retire.apply(Path("plan"))
        capture.assert_called_once_with(REQUEST)
        self.assertEqual(tf.call_args.args[0], ["terraform", "apply", "-input=false", "-no-color", "plan"])
        self.assertEqual([c.args[3]["result"] for c in api.call_args_list[1:]], ["prepared", "deleted"])
        tf.side_effect = subprocess.CalledProcessError(1, "terraform")
        with self.assertRaises(subprocess.CalledProcessError):
            retire.apply(Path("plan"))
        self.assertEqual(api.call_args.args[3]["result"], "unconfirmed")

    @patch.dict(os.environ, ENV, clear=True)
    @patch.object(Path, "read_text", return_value=json.dumps(PLAN))
    @patch("retire.enrollment")
    @patch("retire.capture", return_value=CAPTURED)
    @patch("retire.subprocess.run")
    def test_no_delete_after_backup_or_recording_failure(self, tf, capture, api, read):
        for backup_status in ({"kind": "vm"}, {"kind": "vm", "writerReady": False}):
            api.return_value = {"hosts": {"first": {**HOST["hosts"]["first"], "backup": backup_status}}}
            with self.assertRaises(ValueError):
                retire.apply(Path("plan"))
        capture.assert_not_called()
        api.side_effect = [HOST, RuntimeError("offline")]
        with self.assertRaises(RuntimeError):
            retire.apply(Path("plan"))
        api.side_effect = [HOST]
        capture.side_effect = RuntimeError("backup missing")
        with self.assertRaises(RuntimeError):
            retire.apply(Path("plan"))
        with patch.dict(os.environ, LAB_VM_BACKUP="false"), self.assertRaises(ValueError):
            retire.apply(Path("plan"))
        tf.assert_not_called()

    @patch.dict(os.environ, ENV, clear=True)
    @patch("retire.enrollment", return_value=HOST)
    @patch("retire.subprocess.run")
    def test_a_later_failure_names_the_vms_left_off(self, tf, api):
        second = {**REMOVAL, "change": {**REMOVAL["change"], "before": {**VM, "vm_id": 303, "name": "ithaca"}}}
        plan = json.dumps({"resource_changes": [REMOVAL, second]})
        for capture, confirm, expected in (
            ([CAPTURED, RuntimeError("Drive full")], None, "left shut down: 302. VM 303 may also be off."),
            ([RuntimeError("busy")], None, "left shut down: none. VM 302 may also be off."),
            ([CAPTURED, {**CAPTURED, "vmid": 303}], RuntimeError("started"), "left shut down: 302, 303. Start them"),
        ):
            with patch.object(Path, "read_text", return_value=plan), patch("retire.capture", side_effect=capture), \
                    patch("retire.confirm", side_effect=confirm), redirect_stdout(StringIO()) as public, \
                    self.assertRaises(RuntimeError):
                retire.apply(Path("plan"))
            self.assertIn(expected, public.getvalue())
        tf.assert_not_called()


if __name__ == "__main__":
    unittest.main()
