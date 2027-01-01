from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backups/vm"))
import backup


class Coverage(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.state = Path(folder.name, "homelab")
        for name, value in (("STATE", self.state), ("STARTED", time.monotonic())):
            override = patch.object(backup, name, value)
            override.start()
            self.addCleanup(override.stop)
        pause = patch("backup.time.sleep")
        self.sleep = pause.start()
        self.addCleanup(pause.stop)

    def test_cleanup_and_timeout_keep_both_causes_but_never_argv_or_stdout(self):
        cause = subprocess.TimeoutExpired(["vzdump", "private-arg"], 60, b"private-out", b"bridge offline")
        try:
            raise RuntimeError("Failed cleanup") from cause
        except RuntimeError as exc:
            message = backup.failure(exc)
        self.assertIn("Failed cleanup", message)
        self.assertIn("vzdump timed out after 60s\nbridge offline", message)
        self.assertNotIn("private", message)

    def test_missing_volume_boot_state_and_plaintext(self):
        config = {"scsi0": "homelab:vm-100-disk-0,size=24G", "ide2": "local:cloudinit,media=cdrom",
                  "efidisk0": "local:vm-100-disk-1", "tpmstate0": "local:vm-100-disk-2"}
        names = backup.disks(config)
        self.assertEqual(names, {f"drive-{n}.img.fidx" for n in ["scsi0", "efidisk0", "tpmstate0-backup"]})
        files = [{"filename": n, "size": 512, "crypt-mode": "encrypt"} for n in names | {"qemu-server.conf.blob"}]
        backup.check_files(files, names)
        for item in files:
            for invalid in ({"crypt-mode": "sign-only"}, {"size": 0}):
                with self.assertRaisesRegex(RuntimeError, "Missing or unencrypted"):
                    backup.check_files([dict(f, **invalid) if f == item else f for f in files], names)
            with self.assertRaises(RuntimeError):
                backup.check_files([f for f in files if f != item], names)

    def test_excluded_disks_do_not_look_protected(self):
        for config in ({"virtio1": "homelab:vm-100-disk-1,backup=0"}, {"scsi1": "/dev/disk/by-id/test"},
                       {"unused0": "homelab:vm-100-disk-1"}):
            with self.assertRaises((RuntimeError, ValueError)):
                backup.disks(dict(config, scsi0="homelab:vm-100-disk-0"))

    @patch("backup.get")
    def test_stopped_workload_is_included(self, get):
        get.return_value = [{"vmid": 1, "status": "stopped"}, {"vmid": 2, "template": 1},
                            {"vmid": 3, "tags": "terraform;homelab-platform"}, {"vmid": 4}]
        self.assertEqual(backup.workloads("/nodes/first", [3]), {1, 4})
        with self.assertRaisesRegex(RuntimeError, "Unrecognized platform"):
            backup.workloads("/nodes/first", [])

    @patch("backup.get")
    @patch("backup.subprocess.check_output", return_value=b'{"fingerprint":"actual"}')
    def test_repository_identity_matches_escrow(self, show, get):
        get.return_value = {"type": "pbs", "namespace": "first", "encryption-key": "actual", "server": "pbs",
                            "username": "trial@pbs!first", "datastore": "test"}
        self.assertEqual(backup.repository("test", "first", "actual")[1], "actual")
        with self.assertRaisesRegex(RuntimeError, "fingerprint"):
            backup.repository("test", "first", "expected")
        with self.assertRaisesRegex(RuntimeError, "namespace"):
            backup.repository("test", "second", "actual")

    def test_reporting_requires_https_backup_path(self):
        for url in ["http://test/backup/first", "https://test/alerts"]:
            with self.assertRaisesRegex(RuntimeError, "Invalid backup"):
                backup.report({"url": url}, "failed")

    @patch("backup.vzdump")
    @patch("backup.get")
    def test_no_new_point_or_wrong_key(self, get, dump):
        vm = {"scsi0": "local:disk", "digest": "original"}
        point = {"volid": "store:backup/vm/105/test", "format": "pbs-vm", "vmid": 105, "encrypted": "old"}
        for old in ([point], []):
            get.side_effect = [vm, old, [point]]
            with self.assertRaisesRegex(RuntimeError, "Expected one|Unexpected backup key"):
                backup.backup("/nodes/first", "store", "first", {}, "key", 105, 60)
        self.assertEqual(dump.call_count, 2)

    @patch("backup.check_files")
    @patch("backup.subprocess.check_output", return_value=b"[]")
    @patch("backup.vzdump")
    @patch("backup.get")
    def test_notes_from_proxmox_are_not_a_change(self, get, dump, files, check):
        vm = {"scsi0": "local:disk", "digest": "old", "meta": "creation-qemu=11.0.0,ctime=1"}
        updated = {**vm, "digest": "new", "meta": vm["meta"] + ",rtime=2,uid=abc"}
        point = {"volid": "store:backup/vm/105/test", "format": "pbs-vm", "vmid": 105, "encrypted": "key"}
        get.side_effect = [vm, [], [point], updated]
        self.assertEqual(backup.backup("/nodes/first", "store", "first", {}, "key", 105, 60), "vm/105/test")
        get.side_effect = [vm, [], [point], {**updated, "scsi1": "local:added"}]
        with self.assertRaisesRegex(RuntimeError, "VM 105 changed during backup"):
            backup.backup("/nodes/first", "store", "first", {}, "key", 105, 60)

    @unittest.skipIf(os.name == "nt", "Needs POSIX signals")
    def test_a_hung_vzdump_is_stopped_with_its_worker(self):
        with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryFile() as log:
            fake, worker = Path(folder, "vzdump"), Path(folder, "worker")
            fake.write_text(f"#!/bin/bash\necho started\nsetsid sleep 60 & echo $! > {worker}\ntrap '' TERM\nwait\nwait\n")
            fake.chmod(0o700)
            real = subprocess.Popen.wait
            def impatient(process, timeout=None):
                return real(process, timeout=timeout and min(timeout, 1))
            with patch.dict(os.environ, PATH=folder + ":" + os.environ["PATH"]), \
                    patch.object(subprocess.Popen, "wait", impatient), self.assertRaises(subprocess.TimeoutExpired):
                backup.vzdump(105, "store", 1, log)
            stat = Path("/proc", worker.read_text().strip(), "stat")
            for _ in range(100):
                gone = not stat.exists() or stat.read_text().split()[2] == "Z"
                if gone:
                    break
                threading.Event().wait(0.05)
            self.assertTrue(gone)

    def test_time_is_held_back_for_later_guests(self):
        self.assertEqual(backup.share(17 * 3600, 1), 17 * 3600)
        self.assertEqual(backup.share(17 * 3600, 3), 15 * 3600)
        self.assertEqual(backup.share(17 * 3600, 34), 1800)
        self.assertEqual(backup.share(-5, 2), 60)

    def test_restore_limits_are_checked_at_capture(self):
        backup.restorable({"scsi0": "a:disk", "ide2": "local:9001/vm-9001-cloudinit.qcow2,media=cdrom", "ide0": "none,media=cdrom"})
        for config in ({"args": "x"}, {"hookscript": "x"}, {"cicustom": "x"}, {"sata1": "local:iso/a.iso,media=cdrom"}):
            with self.assertRaisesRegex(RuntimeError, "restore refuses.* " + next(iter(config))):
                backup.restorable(config)

    @patch("backup.report")
    @patch("backup.run")
    def test_report_survives_an_outage_and_a_killed_pass(self, run, report):
        config = {"storage": "store", "namespace": "first", "recovery_fingerprint": "key",
                  "report": {"url": "test", "token": "hidden"}}
        owed = self.state / backup.REPORT
        point = "vm/101/2026-12-23T02:32:41Z"

        def save_one(*args):
            args[4].append(point)
            args[5]()
            return True

        run.side_effect = save_one
        report.side_effect = [OSError("offline"), OSError("offline"), None]
        backup.main(config)
        self.assertEqual((report.call_count, owed.exists()), (3, False))
        self.assertTrue((self.state / backup.COMPLETED).exists())
        # The Worker is down for the whole retry. The stop hook sends it later.
        report.side_effect = OSError("offline")
        with self.assertRaises(OSError):
            backup.main(config)
        self.assertEqual(owed.stat().st_mode & 0o77 if os.name != "nt" else 0, 0)
        report.side_effect = None
        with patch.dict(os.environ, SERVICE_RESULT="exit-code"):
            backup.stopped(config)
        self.assertEqual(json.loads(report.call_args.args[1]), {"result": "success", "points": [point]})
        self.assertFalse(owed.exists())
        report.reset_mock()
        backup.stopped(config)
        report.assert_not_called()

        # systemd killed Python itself. No exception handler ran.
        def killed(*args):
            save_one(*args)
            raise SystemExit

        run.side_effect = killed
        with self.assertRaises(SystemExit):
            backup.main(config)
        report.assert_not_called()
        with patch.dict(os.environ, SERVICE_RESULT="timeout"):
            backup.stopped(config)
        body = json.loads(report.call_args.args[1])
        self.assertEqual((body["result"], body["points"]), ("failed", [point]))
        self.assertIn("(timeout). 1 VM(s) were saved", body["diagnostic"]["message"])
        with patch.dict(os.environ, SERVICE_RESULT="signal"):
            backup.stopped(config)  # Killed before the pass owned the lock.
        self.assertEqual(json.loads(report.call_args.args[1])["points"], [])

        # An old success must not look like a fresh backup on arrival.
        backup.save("success", [point])
        record = json.loads(owed.read_text())
        owed.write_text(json.dumps({**record, "saved": time.time() - 24 * 3600}))
        backup.deliver(config["report"])
        body = json.loads(report.call_args.args[1])
        self.assertEqual((body["result"], body["points"]), ("failed", [point]))
        self.assertIn("arrived 24 hours late", body["diagnostic"]["message"])

        refused = RuntimeError("HTTP 401")
        refused.permanent = True
        backup.save("success", [])
        report.reset_mock()
        report.side_effect = refused
        with self.assertRaises(RuntimeError):
            backup.deliver(config["report"])
        report.assert_called_once()

    @patch("backup.get", return_value={})
    @patch("backup.report")
    @patch("backup.backup")
    @patch("backup.workloads")
    @patch("backup.repository", return_value=({}, "key"))
    def test_one_failure_reports_once_and_later_guests_run(self, repo, workloads, run, report, get):
        config = {"storage": "store", "namespace": "first", "recovery_fingerprint": "key", "report": {"url": "test"}}
        workloads.return_value = {100, 101}
        point = "vm/101/2026-12-23T02:32:41Z"
        run.side_effect = [subprocess.CalledProcessError(1, ["vzdump", "hidden-argv"], output=b"hidden-output",
                                                         stderr=b"upload failed\nDrive quota exhausted"), point]
        with self.assertRaises(RuntimeError), patch("sys.stderr", new_callable=StringIO) as errors:
            backup.main(config)
        self.assertIn("VM 100 backup failed", errors.getvalue())
        self.assertEqual([c.args[-2] for c in run.call_args_list], [100, 101])
        report.assert_called_once()
        payload = json.loads(report.call_args.args[1])
        self.assertEqual(payload["result"], "failed")
        self.assertEqual(payload["points"], [point])
        self.assertIn("VM 100 backup failed", payload["diagnostic"]["message"])
        self.assertIn("upload failed\nDrive quota exhausted", payload["diagnostic"]["message"])
        self.assertNotIn("hidden-", str(payload) + errors.getvalue())
        run.side_effect = None
        run.return_value = point
        # Keep the point, but never call a VM protected when restore refuses it.
        get.side_effect = [{"args": "-cpu host"}, {}]
        with self.assertRaisesRegex(RuntimeError, "(?s)VM 100 backup failed.*refuses a VM with args"), \
                patch("sys.stderr", new_callable=StringIO):
            backup.main(config)
        self.assertEqual(json.loads(report.call_args.args[1])["points"], [point, point])
        get.side_effect = None
        report.reset_mock()
        workloads.side_effect = [{100, 101}, {101}]
        with self.assertRaisesRegex(RuntimeError, "Workloads changed"):
            backup.main(config)
        workloads.side_effect = None
        backup.main(config)
        self.assertEqual([json.loads(c.args[-1])["result"] for c in report.call_args_list], ["failed", "success"])
        workloads.return_value = set()
        report.reset_mock()
        backup.main(config)
        report.assert_not_called()


if __name__ == "__main__":
    unittest.main()
