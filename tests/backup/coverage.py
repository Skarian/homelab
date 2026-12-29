from io import StringIO
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backups/vm"))
import backup


class Coverage(unittest.TestCase):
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

    @patch("backup.subprocess.run")
    @patch("backup.get")
    def test_no_new_point_or_wrong_key(self, get, dump):
        vm = {"scsi0": "local:disk", "digest": "original"}
        point = {"volid": "store:backup/vm/105/test", "format": "pbs-vm", "vmid": 105, "encrypted": "old"}
        for old in ([point], []):
            get.side_effect = [vm, old, [point]]
            with self.assertRaisesRegex(RuntimeError, "Expected one|Unexpected backup key"):
                backup.backup("/nodes/first", "store", "first", {}, "key", 105)
        self.assertEqual(dump.call_count, 2)

    @patch("backup.report")
    @patch("backup.backup")
    @patch("backup.workloads")
    @patch("backup.repository", return_value=({}, "key"))
    def test_one_failure_reports_once_and_later_guests_run(self, repo, workloads, run, report):
        config = {"storage": "store", "namespace": "first", "recovery_fingerprint": "key", "report": {"url": "test"}}
        workloads.return_value = {100, 101}
        point = "vm/101/2026-12-23T02:32:41Z"
        run.side_effect = [subprocess.CalledProcessError(1, ["vzdump", "hidden-argv"], output=b"hidden-output",
                                                         stderr=b"upload failed\nDrive quota exhausted"), point]
        with self.assertRaises(RuntimeError), patch("sys.stderr", new_callable=StringIO) as errors:
            backup.main(config)
        self.assertIn("VM 100 backup failed", errors.getvalue())
        self.assertEqual([c.args[-1] for c in run.call_args_list], [100, 101])
        report.assert_called_once()
        payload = json.loads(report.call_args.args[1])
        self.assertEqual(payload["result"], "failed")
        self.assertEqual(payload["points"], [point])
        self.assertIn("VM 100 backup failed", payload["diagnostic"]["message"])
        self.assertIn("upload failed\nDrive quota exhausted", payload["diagnostic"]["message"])
        self.assertNotIn("hidden-", str(payload) + errors.getvalue())
        run.side_effect = None
        run.return_value = point
        workloads.side_effect = [{100, 101}, {101}]
        with self.assertRaisesRegex(RuntimeError, "Workloads changed"):
            backup.main(config)
        workloads.side_effect = None
        backup.main(config)
        self.assertEqual([json.loads(c.args[-1])["result"] for c in report.call_args_list], ["failed", "failed", "success"])
        workloads.return_value = set()
        report.reset_mock()
        backup.main(config)
        report.assert_not_called()


if __name__ == "__main__":
    unittest.main()
