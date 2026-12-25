from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "proxmox" / "health"))
from report import summary, send


class Reports(unittest.TestCase):
    def setUp(self):
        self.store = dict(type="lvmthin", active=1, enabled=1, used=9, total=10)
        self.pool = dict(lv_state="a", metadata_used=1, metadata_size=4)

    def test_private_summary_and_actual_success(self):
        disks = [dict(health=s, serial="private") for s in ("OK", "PASSED", "UNKNOWN", "FAILED")]
        data = summary([self.store, dict(self.store, type="pbs", active=0)], [self.pool],
                       disks, (None, None), {"lastBackup": 1234, "failed": True})
        self.assertEqual(data, dict(storage=90, metadata=25, diskErrors=1, diskUnknown=1,
                                    updates=None, security=None, lastBackup=1234, failed=True))

    def test_inactive_store_and_unhealthy_pool(self):
        data = summary([dict(self.store, active=0)], [dict(self.pool, lv_state="s")], [], (9, 2), None)
        self.assertEqual((data["storage"], data["metadata"]), (100, 100))
        self.assertNotIn("lastBackup", data)
        with self.assertRaises(ValueError):
            summary([], [], [], (None, None), None)

    @patch("report.HTTPSConnection")
    def test_https_only_without_following_redirects(self, connect):
        with self.assertRaises(ValueError):
            send(dict(url="http://example.invalid/report/trial", token="secret"), {})
        connect.assert_not_called()
        connect.return_value.getresponse.return_value.status = 302
        with self.assertRaisesRegex(RuntimeError, "HTTP 302"):
            send(dict(url="https://example.invalid/report/trial", token="secret"), {})
        connect.return_value.request.assert_called_once()
        connect.return_value.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
