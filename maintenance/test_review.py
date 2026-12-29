import io
import json
import os
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

import review


class Review(unittest.TestCase):
    @patch("review.diagnostics.send", return_value="Private reference")
    def test_each_lookup_and_the_publish_failure_survive_the_public_summary(self, send):
        def missing():
            raise ValueError("upstream missing version")

        def rejected():
            raise subprocess.CalledProcessError(1, ["gh", "secret-command"],
                                                stderr=b"quota exceeded\nBearer hidden-credential")

        entries = [("one", "1", missing), ("two", "2", rejected), ("three", "1", lambda: "2")]
        public = io.StringIO()
        env = dict(GITHUB_ACTIONS="true", GITHUB_REF="refs/heads/main",
                   GITHUB_EVENT_NAME="schedule", GITHUB_REPOSITORY="example/homelab")
        with patch.dict(os.environ, env), patch("review.sources", return_value=entries), \
                patch("review.publish", side_effect=ValueError("issue is locked")), \
                patch("sys.stdout", public), patch("sys.stderr", public), self.assertRaisesRegex(SystemExit, "3 maintenance"):
            review.main(True)
        detail = send.call_args.args[1]
        for reason in ("upstream missing version", "quota exceeded", "issue is locked"):
            self.assertIn(reason, detail)
            self.assertNotIn(reason, public.getvalue())
        self.assertNotIn("secret-command", detail)
        self.assertNotIn("hidden-credential", detail)
        self.assertIn("`three` from `1` to `2`", public.getvalue())

    @patch("review.subprocess.check_output")
    def test_github_refusal_keeps_only_the_error_fields(self, check):
        check.side_effect = subprocess.CalledProcessError(1, ["gh"], output=b'{"message":"release missing","private":"hidden"}',
                                                          stderr=b"HTTP 404")
        failures = []
        review.compare([("action", "1", lambda: review.release("user/repo"))], failures)
        self.assertIn("release missing", failures[0])
        self.assertIn("HTTP 404", failures[0])
        self.assertNotIn("hidden", failures[0])

    def test_comparison_and_failed_lookup(self):
        entries = [("same", "1", lambda: "1"), ("new", "1", lambda: "2"),
                   ("missing", "1", lambda: {}["version"]), ("bad", "1", lambda: "@mention")]
        result = review.compare(entries)
        body = review.render(result, "Last complete release check 2026-01-01\n", "2026-02-02", "unknown")
        self.assertIn("Last complete release check 2026-01-01", body)
        self.assertIn("`new` from `1` to `2`", body)
        self.assertIn("`missing`", body)
        self.assertNotIn("@mention", body)
        self.assertNotIn("`same`", body)

    @patch("review.github")
    def test_keep_one_bot_issue_and_do_not_edit_lookalikes(self, github):
        owned = {"user": {"login": "github-actions[bot]"}, "number": 19, "body": review.MARKER + "\n"}
        pages = [[dict(owned, user={"login": "other"}), dict(owned, pull_request={})], [owned]]
        github.side_effect = [pages[:1], {}, pages, {}]
        for _ in range(2):
            review.publish("fixture/lab", (4, [], []), "2026-02-02", "pending")
        self.assertEqual(github.call_args_list[1].args, ("repos/fixture/lab/issues", "--method", "POST"))
        self.assertEqual(github.call_args_list[3].args, ("repos/fixture/lab/issues/19", "--method", "PATCH"))
        with self.assertRaises(ValueError):
            review.previous([owned, owned])

    def test_expected_pin_sources(self):
        entries = list(review.sources())
        expected = {"Terraform", "PVE installer", "ansible-core", "Proxmox provider", "wrangler", "actions/checkout",
                    "Tailscale", "tsidp",
                    "proxmox-datacenter-manager", "proxmox-datacenter-manager-ui", "proxmox-backup-server"}
        self.assertTrue(expected.issubset(name for name, _, _ in entries))
        self.assertTrue(all(pin for _, pin, _ in entries))

    @patch("review.packages_index")
    def test_numerical_version_order(self, index):
        index.return_value = "".join(f"Package: proxmox-backup-client\nArchitecture: amd64\nVersion: {v}\n\n"
                                     for v in ["4.2.16-2", "4.2.9-1", "4.2.16-1"])
        self.assertEqual(review.proxmox_release("proxmox-backup-client"), "4.2.16-2")

    def test_private_fleet_status(self):
        now = 2_000_000
        def fleet(reports):
            return subprocess.check_output(
                ["jq", "-er", "--argjson", "now", str(now), "-f", str(Path(__file__).with_name("fleet.jq"))],
                input=json.dumps({"reports": reports}), text=True).strip()
        self.assertEqual(fleet({}), "unknown")
        hosts = {"sensitive": {"at": now, "updates": 0}}
        self.assertEqual(fleet(hosts), "current")
        service = {"ready": True, "updates": 1}
        hosts["sensitive"]["appliances"] = {"management": service, "backup": None}
        self.assertEqual(fleet(hosts), "unknown")
        hosts["sensitive"]["appliances"]["backup"] = {"ready": False, "updates": 0}
        self.assertEqual(fleet(hosts), "unknown")
        hosts["sensitive"]["appliances"]["backup"]["ready"] = True
        self.assertEqual(fleet(hosts), "pending")
        service["updates"] = 0
        self.assertEqual(fleet(hosts), "current")
        hosts["other"] = {"at": now, "updates": 4}
        self.assertEqual(fleet(hosts), "pending")
        hosts["sensitive"]["at"] -= 900_000
        self.assertEqual(fleet(hosts), "unknown")
        hosts["sensitive"] = {"at": now, "updates": None}
        self.assertEqual(fleet(hosts), "unknown")


if __name__ == "__main__":
    unittest.main()
