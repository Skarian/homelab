"""Offline Cloudflare reconciliation tests. Never connect to the real account."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import parse_qs

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "deploy"))
import tunnels as cf

account, zone = "a" * 32, "b" * 32
base, dns = f"accounts/{account}/cfd_tunnel", f"zones/{zone}/dns_records"
source = (root / "config/tunnels.json").read_text()
domain = "test.invalid"


class Cloudflare:
    def __init__(self):
        self.tunnels, self.configs, self.dns, self.writes = {}, {}, {}, []
        self.next = 1

    def __call__(self, path, method="GET", body=None):
        path, _, query = path.partition("?")
        if method != "GET":
            self.writes.append((method, path))
        if query:
            params = parse_qs(query)
            page = int(params["page"][0])
            items = list((self.tunnels if path == base else self.dns).values())
            for key, field in (("comment.exact", "comment"), ("name", "name")):
                if key in params:
                    items = [item for item in items if item.get(field) == params[key][0]]
            # Even tiny fixtures exercise pagination.
            result = items[page-1:page]
            return dict(result=deepcopy(result), result_info=dict(page=page, count=len(result), total_count=len(items)))
        if path == base and method == "POST":
            uid = f"01234567-abcd-1234-5678-{self.next:012d}"
            self.next += 1
            self.tunnels[uid] = dict(body, id=uid, tun_type="cfd_tunnel", account_tag=account)
            return dict(result=self.tunnels[uid])
        if path.startswith(base + "/") and path.endswith("/configurations"):
            uid = path.split("/")[-2]
            assert uid in self.tunnels
            if method == "PUT":
                self.configs[uid] = dict(deepcopy(body["config"]), originRequest={})
            return dict(result=dict(tunnel_id=uid, config=self.configs.get(uid)))
        if path == dns and method == "POST":
            uid = f"{self.next:032x}"
            self.next += 1
            self.dns[uid] = dict(body, id=uid)
            return dict(result=self.dns[uid])
        if path.startswith(dns + "/"):
            uid = path.split("/")[-1]
            if method == "DELETE":
                return dict(result=self.dns.pop(uid))
            if method == "PATCH":
                self.dns[uid].update(body)
            return dict(result=self.dns[uid])
        raise AssertionError((method, path))


class Tunnels(unittest.TestCase):
    def setUp(self):
        self.api = Cloudflare()
        self.specs = {"trial": cf.desired(source, domain)["trial"]}

    def sync(self, apply=True, **pins):
        return cf.reconcile(self.api, self.specs, account, zone, pins, apply)

    def test_all_tunnels_repeat_and_drift(self):
        self.specs["music"] = {"ingress": [
            {"hostname": "music.test.invalid", "service": "http://localhost:8090"}, {"service": "http_status:404"}]}
        self.assertEqual(self.sync(False)[0], ["trial create", "music create"])
        self.assertFalse(self.api.writes)
        _, ids = self.sync()
        self.assertEqual(len(self.api.writes), 6)
        self.api.writes.clear()
        self.assertEqual(self.sync(), ([], ids))
        self.assertFalse(self.api.writes)
        self.api.configs[ids["trial"]]["ingress"][0]["path"] = ".*"
        next(iter(self.api.dns.values()))["proxied"] = False
        self.assertEqual(self.sync()[0], ["trial ingress", "trial DNS"])
        self.assertEqual(self.sync(), ([], ids))
        self.assertEqual(len(self.api.writes), 2)
        self.specs["music"]["ingress"].pop(0)
        self.assertEqual(self.sync()[0], ["music ingress", "music withdraw DNS"])
        self.assertEqual(self.sync(), ([], ids))
        self.assertEqual(len(self.api.dns), 1)
        self.assertEqual(len(self.api.tunnels), 2)

    def test_retry_interrupted_create_and_repair_missing_dns(self):
        _, ids = self.sync()
        self.api.configs.clear()
        self.api.dns.clear()
        self.assertEqual(self.sync(), (["trial ingress", "trial DNS"], ids))
        self.api.dns.clear()
        self.assertEqual(self.sync(), (["trial DNS"], ids))
        self.assertEqual(self.sync(), ([], ids))

    def test_migration_requires_existing_uuid(self):
        _, ids = self.sync()
        self.api.tunnels[ids["trial"]]["name"] = "legacy"
        record = next(iter(self.api.dns.values()))
        del record["comment"]
        self.api.writes.clear()
        with self.assertRaisesRegex(ValueError, "conflicting"):
            self.sync()
        with self.assertRaisesRegex(ValueError, "Pinned"):
            self.sync(trial="12345678-1234-1234-1234-123456789012")
        self.assertFalse(self.api.writes)
        self.assertEqual(self.sync(**ids), (["trial DNS"], ids))
        self.assertEqual(self.sync(**ids), ([], ids))
        record["comment"] = "belongs to another service"
        with self.assertRaisesRegex(ValueError, "conflicting"):
            self.sync(**ids)
        self.assertEqual(len(self.api.writes), 1)

    def test_conflicts_and_identity(self):
        _, ids = self.sync()
        uid = ids["trial"]
        self.api.tunnels[uid]["config_src"] = "local"
        with self.assertRaisesRegex(ValueError, "identity"):
            self.sync()
        self.api.tunnels[uid]["config_src"] = "cloudflare"
        self.api.tunnels["another"] = dict(self.api.tunnels[uid], id="another")
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            self.sync()
        del self.api.tunnels["another"]
        self.api.dns.clear()
        self.api.configs[uid]["ingress"][0]["service"] = "http://unrelated"
        with self.assertRaisesRegex(ValueError, "adopt"):
            self.sync()

    def test_private_routes_and_marker(self):
        for target in ("home.{domain}", "backup.{domain}", "enroll.{domain}", "backup.staging.{domain}",
                       "trial.{domain}", "other.zone"):
            specs = json.loads(source)
            specs["other"] = {"ingress": [{"hostname": target, "service": "http://localhost"},
                                          {"service": "http_status:404"}]}
            with self.assertRaises(ValueError):
                cf.desired(json.dumps(specs), domain)
        with self.assertRaises(ValueError):
            cf.desired(source.replace("^/$", ".*"), domain)
        with self.assertRaises(ValueError):
            cf.desired('{"trial":{}, "trial":{}}', domain)


if __name__ == "__main__":
    unittest.main()
