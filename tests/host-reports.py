import json
import os
from pathlib import Path
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from io import StringIO
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "proxmox" / "health"))
from report import appliance, awaiting_setup, dashboard_health, summary, send, updates, weekly_job, spare_scan
import report as collector


class Reports(unittest.TestCase):
    @patch("report.send")
    @patch("report.collect", side_effect=OSError(5, "private disk read failure"))
    def test_collection_failure_keeps_local_detail_and_does_not_replace_the_original(self, collect, send):
        send.side_effect = RuntimeError("offline")
        config = {"token": "private"}
        with patch.dict(os.environ, INVOCATION_ID="b" * 32), patch("sys.stderr", new_callable=StringIO) as errors:
            with self.assertRaisesRegex(OSError, "private disk"):
                collector.main(config)
        self.assertIn("private disk read failure", errors.getvalue())
        self.assertIn("offline", errors.getvalue())
        send.assert_called_once_with(config, {"collectionFailed": True, "diagnostic": {
            "invocation": "b" * 32, "message": "Collect Proxmox host health OSError errno 5"}})

    @patch("report.send")
    @patch("report.spare_scan", return_value="failed")
    @patch("report.updates", return_value=(1, 0))
    @patch("report.read", side_effect=[[{"enabled": True, "type": "dir", "active": True, "used": 1, "total": 10}], [], []])
    def test_failed_spare_scan_carries_the_service_context(self, read, updates, spare, send):
        collector.main({})
        sample = send.call_args.args[-1]
        self.assertEqual(sample["storage"], 10)
        self.assertIn("Storage expansion service failed", sample["diagnostic"]["message"])

    @patch("report.subprocess.check_output")
    def test_spare_scan(self, run):
        for status, expected in (("activating", "pending"), ("inactive", "ok"), ("failed", "failed"),
                                 ("unexpected", "unknown")):
            run.return_value = status + "\n"
            self.assertEqual(spare_scan(), expected)
        run.side_effect = subprocess.TimeoutExpired("systemctl", 10)
        self.assertEqual(spare_scan(), "unknown")

    def test_weekly_pbs_checks_require_recent_success(self):
        now = 1800000000
        with TemporaryDirectory() as directory, patch("report.time.time", return_value=now):
            path = Path(directory) / "job.json"
            config = Path(directory) / "datastore.cfg"

            def check(path):
                return weekly_job(path, config, "datastore: homelab")

            self.assertEqual(check(path), "pending")
            config.write_text("datastore: other\n\tpath /other\n")
            self.assertEqual(check(path), "pending")
            config.write_text("datastore: homelab\n\tpath /mnt\n")
            self.assertEqual(check(path), "unknown")
            path.write_text("{")
            self.assertEqual(check(path), "unknown")
            for record, expected in [
                ({"created": {"time": now}}, "pending"),
                ({"created": {"time": now + 1}}, "unknown"),
                ({"started": {"upid": ""}}, "unknown"),
                ({"finished": {"state": "OK"}}, "unknown"),
                ({"finished": {"state": {"Warning": {"count": 1, "endtime": now}}}}, "failed"),
                ({"created": {"time": now - 8 * 86400}}, "overdue"),
                ({"finished": {"state": {"OK": {"endtime": now - 7 * 86400}}}}, "ok"),
                ({"finished": {"state": {"OK": {"endtime": now - 8 * 86400}}}}, "overdue"),
                ({"finished": {"state": {"OK": {"endtime": now + 1}}}}, "unknown"),
                ({"finished": {"state": {"Error": {"message": "private", "endtime": now}}}}, "failed"),
                ({"unexpected": "private"}, "unknown"),
            ]:
                path.write_text(json.dumps(record))
                self.assertEqual(check(path), expected)
            path.write_text(json.dumps({"started": {"upid": "private"}}))
            os.utime(path, (now, now))
            self.assertEqual(check(path), "pending")
            os.utime(path, (now, now - 86400))
            self.assertEqual(check(path), "overdue")
            os.utime(path, (now, now + 1))
            self.assertEqual(check(path), "unknown")

    def test_a_service_is_expected_only_after_deploy_has_set_it_up(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            for unit in ("homelab-bridge.service", "homelab-idp.service"):
                self.assertTrue(awaiting_setup(unit, root))
            (root / "homelab-idp.json").touch()
            (root / "proxmox-backup").mkdir()
            (root / "proxmox-backup/datastore.cfg").write_text("datastore: homelab\n\tpath /mnt\n")
            for unit in ("homelab-bridge.service", "homelab-idp.service", "other.service"):
                self.assertFalse(awaiting_setup(unit, root))

    def setUp(self):
        self.store = dict(type="lvmthin", active=1, enabled=1, used=9, total=10)
        self.pool = dict(lv_state="a", metadata_used=1, metadata_size=4)

    def test_private_summary(self):
        disks = [dict(health=s, serial="private") for s in ("OK", "PASSED", "UNKNOWN", "FAILED")]
        data = summary([self.store, dict(self.store, type="pbs", active=0)], [self.pool],
                       disks, (None, None))
        self.assertEqual(data, dict(storage=90, metadata=25, diskErrors=1, diskUnknown=1,
                                    updates=None, security=None))

    @patch("report.time.time", return_value=1800000000)
    def test_security_count_requires_a_current_trusted_package_index(self, _clock):
        apt, apt_pkg = Mock(), Mock()
        apt.Cache.return_value = [Mock(is_upgradable=True, candidate=Mock(
            origins=[Mock(label="Debian-Security", archive="stable-security")]))]
        feed = Mock(uri="https://mirror.test/", dist="trixie-security", is_trusted=True)
        sources = apt_pkg.SourceList.return_value
        sources.list = [feed]
        apt_pkg.config.find.return_value = "amd64"
        apt_pkg.uri_to_filename.return_value = "mirror_dists_trixie-security_"
        with TemporaryDirectory() as folder, patch.dict(sys.modules, {"apt": apt, "apt_pkg": apt_pkg}):
            apt_pkg.config.find_dir.return_value = folder
            root = Path(folder)
            (root / "debian_dists_trixie-updates_InRelease").touch()
            self.assertEqual(updates(), (None, None))
            release = root / "mirror_dists_trixie-security_InRelease"
            packages = root / "mirror_dists_trixie-security_main_binary-amd64_Packages.lz4"
            release.write_text("Valid-Until: Wed, 01 Jan 2031 00:00:00 UTC\n")
            self.assertEqual(updates(), (None, None))
            packages.touch()
            self.assertEqual(updates(), (None, None))
            packages.write_bytes(b"index")
            self.assertEqual(updates(), (1, 1))
            apt.Cache.return_value = []
            self.assertEqual(updates(), (0, 0))
            feed.is_trusted = False
            self.assertEqual(updates(), (None, None))
            feed.is_trusted = True
            sources.list = []
            self.assertEqual(updates(), (None, None))
            sources.list = [feed]
            for stamp in ["", "invalid", "Thu, 01 Jan 2026 00:00:00 UTC"]:
                release.write_text("Valid-Until: " + stamp + "\n")
                self.assertEqual(updates(), (None, None))

    def test_inactive_store_and_unhealthy_pool(self):
        data = summary([dict(self.store, active=0)], [dict(self.pool, lv_state="s")], [], (9, 2))
        self.assertEqual((data["storage"], data["metadata"]), (100, 100))
        self.assertNotIn("lastBackup", data)
        with self.assertRaises(ValueError):
            summary([], [], [], (None, None))

    @patch("report.subprocess.check_output")
    @patch("report.read")
    def test_guest_failure_preserves_exit_signal_and_truncation_without_trusting_guest_text(self, read, execute):
        read.return_value = dict(name="backup", tags="homelab-platform;guest-backup")
        execute.return_value = json.dumps({"exitcode": 124, "signal": 9, "out-truncated": True,
                                           "err-truncated": True, "err-data": "private reason", "pid": "private"})
        with patch("report.problems", []), patch("sys.stderr", new_callable=StringIO) as log:
            self.assertIsNone(appliance("backup", 9102, {}))
            summary = " ".join(collector.problems)
            self.assertIn("private reason", log.getvalue())
            self.assertNotIn("private", summary)
            self.assertIn("stderr was truncated", summary)
            self.assertIn("exitcode 124, signal 9, stdout truncated", summary)

    @patch("report.subprocess.check_output")
    @patch("report.read")
    def test_agent_only_visits_current_platform_guests(self, read, execute):
        config = dict(domain="lab.test", token="never-forward-this", sso=True, bridge=True)
        read.return_value = dict(name="backup", tags="homelab-platform;guest-backup;terraform")
        sample = dict(ready=True, updates=1, security=0, expires=1800000000, verify="failed", gc="ok")
        execute.return_value = json.dumps({"exitcode": 0, "out-data": json.dumps(dict(sample, private=1))})
        self.assertEqual(appliance("backup", 9102, config), sample)
        read.assert_called_once_with("qemu/9102/config", "--current", "1", timeout=15)
        self.assertEqual(execute.call_args.args[0][-3:], ["backup", "lab.test", "homelab-bridge.service"])
        self.assertNotIn(config["token"], str(execute.call_args))
        execute.return_value = json.dumps({"exitcode": 0, "out-data": json.dumps(
            dict(sample, verify="private", gc="disabled"))})
        self.assertEqual(appliance("backup", 9102, config), dict(sample, verify="unknown", gc="unknown"))
        self.assertEqual(appliance("backup", 9102, dict(config, bridge=False)),
                         dict(sample, verify="disabled", gc="disabled"))
        for response in ({"pid": 12}, {"exitcode": 0, "out-data": "invalid"},
                         {"exitcode": 0, "out-data": json.dumps(dict(sample, updates="private"))}):
            execute.return_value = json.dumps(response)
            self.assertIsNone(appliance("backup", 9102, config))
        execute.side_effect = subprocess.TimeoutExpired("qm", 80)
        self.assertIsNone(appliance("backup", 9102, config))
        execute.reset_mock()
        self.assertIsNone(appliance("backup", "private", config))
        self.assertIsNone(appliance("workload", 9102, config))
        for change in (dict(name="delphi"), dict(template=1), dict(tags="guest-backup")):
            read.return_value = dict(name="backup", tags="homelab-platform;guest-backup") | change
            self.assertIsNone(appliance("backup", 9102, config))
        execute.assert_not_called()

    @patch.dict(sys.modules, dashboard=Mock())
    @patch("report.updates", return_value=(1, 0))
    @patch("report.socket.create_connection")
    def test_stopped_service_is_not_a_bad_certificate(self, connect, packages):
        connect.side_effect = ConnectionRefusedError()
        data = dashboard_health("management", "lab.test", "")
        self.assertEqual(data, dict(ready=False, updates=1, security=0, expires=None))
        connect.side_effect = ssl.SSLCertVerificationError()
        self.assertEqual(dashboard_health("backup", "lab.test", "")["expires"], 0)

    @patch("report.HTTPSConnection")
    def test_https_only_without_following_redirects(self, connect):
        with self.assertRaises(ValueError):
            send(dict(url="http://example.invalid/report/trial", token="secret"), {})
        connect.assert_not_called()
        connect.return_value.getresponse.return_value.status = 302
        with self.assertRaisesRegex(RuntimeError, "HTTP 302"):
            send(dict(url="https://example.invalid/report/trial", token="secret"), {})
        connect.assert_called_once_with("example.invalid", 443, timeout=30)
        connect.return_value.request.assert_called_once()
        connect.return_value.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
