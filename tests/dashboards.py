"""Offline dashboard checks. No network credentials are read."""

from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "deploy"), str(ROOT / "platform")]
import certificates
import dashboards
import tailnet


class PrivateAccess(unittest.TestCase):
    @patch.dict(os.environ, {"PLATFORM_CLIENT_ID": "id", "PLATFORM_CLIENT_SECRET": "fixture-only"})
    @patch("dashboards.http.client.HTTPSConnection")
    def test_auth_key_is_single_use_and_limited_to_one_role(self, connection):
        token, key = BytesIO(b'{"access_token":"bearer"}'), BytesIO(b'{"key":"one-use"}')
        token.status, key.status = 200, 201
        conn = connection.return_value
        conn.getresponse.side_effect = [token, key]
        self.assertEqual(dashboards.one_use_key("tag:homelab-pdm"), "one-use")
        oauth, create = conn.request.call_args_list
        self.assertEqual(oauth.args, ("POST", "/api/v2/oauth/token"))
        self.assertEqual(create.args, ("POST", "/api/v2/tailnet/-/keys"))
        self.assertEqual(create.kwargs["headers"]["Authorization"], "Bearer bearer")
        self.assertEqual(json.loads(create.kwargs["body"]), {"expirySeconds": 600, "capabilities": {
            "devices": {"create": {"reusable": False, "ephemeral": False, "preauthorized": True,
                                   "tags": ["tag:homelab-pdm"]}}}})

    def test_appliance_identity_and_only_private_forwarding(self):
        hostname = "homelab-pbs"
        suffix = "tails.lab.test"
        device = {"DNSName": hostname + "." + suffix + ".", "Tags": ["tag:" + hostname],
                  "TailscaleIPs": ["100.64.0.7", "fd7a::2"], "Online": True}
        status = {"Self": device, "BackendState": "Running", "CurrentTailnet": {"MagicDNSSuffix": suffix}}
        self.assertEqual(tailnet.identity(status, hostname, suffix), "100.64.0.7")
        for change in ({"DNSName": "other."}, {"Tags": []}, {"Tags": ["tag:homelab"]},
                       {"Online": False}, {"TailscaleIPs": ["192.168.1.1"]}):
            with self.assertRaises(ValueError):
                tailnet.identity({**status, "Self": {**device, **change}}, hostname, suffix)
        request = {"role": "backup", "suffix": suffix}
        settings = {"TCP": {"443": {"TCPForward": "127.0.0.1:8007"}}}
        with patch.object(tailnet.socket, "gethostname", return_value="backup"), patch.object(tailnet, "command") as cli:
            cli.side_effect = [json.dumps(status), "{}", "", json.dumps(settings)]
            self.assertEqual(tailnet.configure(request), {"address": "100.64.0.7"})
            self.assertEqual(cli.call_args_list[2].args, ("serve", "--bg", "--tcp=443", "tcp://127.0.0.1:8007"))
            for bad in ({"AllowFunnel": {"other:443": True}}, {"Web": {}}, {"TCP": {"80": {}}}):
                cli.side_effect = [json.dumps(status), json.dumps(bad), json.dumps(bad)]
                with self.assertRaises(ValueError):
                    tailnet.configure(request)
            cli.side_effect = [json.dumps({"BackendState": "NeedsLogin"})]
            self.assertEqual(tailnet.configure(request), {"needs_login": True})

    @patch("dashboards.subprocess.run")
    @patch("dashboards.one_use_key", return_value="temporary")
    @patch("dashboards.login", return_value=("item", "console"))
    @patch.dict(os.environ, {"PLATFORM_TAILNET": "lab.ts.net", "CLOUDFLARE_ZONE_ID": "x",
                            "ACME_DNS_TOKEN": "dns", "ACME_CONTACT": "user@lab.test", "ACME_TERMS": "terms",
                            "CLOUDFLARE_API_TOKEN": "deploy", "OP_SERVICE_ACCOUNT_TOKEN": "runner"})
    def test_connection_reuses_state_without_reissuing_a_key(self, login, issue, dns):
        machine, reply = Mock(), {"name": "home.lab.test"}
        session = {"address": "100.96.0.1"}
        machine.script.side_effect = [reply, {"needs_login": True}, session, reply, session]
        for _ in range(2):
            dashboards.connect(machine, "management", "lab.test", "vault")
        issue.assert_called_once_with("tag:homelab-pdm")
        self.assertEqual(dns.call_args.args[0][-2:], ["home.lab.test", session["address"]])
        self.assertEqual(set(dns.call_args.kwargs["env"]), {"PATH", "HOME", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ZONE_ID"})
        machine.script.side_effect = [reply, {"address": "192.168.1.1"}]
        with self.assertRaises(ValueError):
            dashboards.connect(machine, "management", "lab.test", "vault")
        self.assertEqual(dns.call_count, 2)

    def test_foreign_domain_and_plugin_are_preserved(self):
        api = Mock(return_value={"acmedomain0": "images.lab.test"})
        with self.assertRaises(ValueError):
            certificates.certificate(Mock(product="PBS", api=api), "backup.lab.test")
        api.assert_called_once_with("nodes/localhost/config")
        entry = {"plugin": "homelab", "type": "dns", "api": "cf", "data": "CF_Zone_ID=other"}
        api.side_effect = [[entry], entry]
        with self.assertRaises(ValueError):
            certificates.plugin(api, "cf", "CF_Zone_ID=mine\nCF_Token=fake\n")
        self.assertEqual(api.call_count, 3)

    def test_wrong_issuer_refused_and_omitted_contacts_accepted(self):
        for url in ("https://acme.lab.test", "https://unrelated.lab.test"):
            api = Mock(side_effect=[[{"name": "homelab"}], {"directory": url, "account": {"status": "valid"}}])
            if url.endswith("//acme.lab.test"):
                certificates.account(api, url, "test@lab.test", "terms")
            else:
                with self.assertRaises(ValueError):
                    certificates.account(api, "https://acme.lab.test", "test@lab.test", "terms")

    def test_dns_rejects_other_names_and_addresses_before_connecting(self):
        for name, address in [("work.lab.test", "100.100.0.1"), ("home.lab.test", "100.63.255.255"),
                              ("backup.lab.test", "100.128.1.1"), ("home.lab.test", "100.70.256.0")]:
            result = subprocess.run(["bash", ROOT / "deploy/dashboard-dns.sh", name, address], timeout=3)
            self.assertNotEqual(result.returncode, 0)

    def test_untrusted_or_foreign_candidate_never_replaces_dns(self):
        with TemporaryDirectory() as tmp:
            cli = Path(tmp) / "curl"
            log = Path(tmp) / "requests"
            cli.write_text("""#!/bin/bash
set -eu
if [[ "$*" == *api.cloudflare.com* ]]; then
    if [[ "$*" == *" -X "* ]]; then echo "write" >> "$LOG"; exit 1; fi
    echo lookup >> "$LOG"
    echo '{"success":true,"result":[{"type":"A","name":"home.lab.test","id":"taken","comment":"unrelated"}]}'
else
    echo verify >> "$LOG"
    [[ "$*" == *'--resolve home.lab.test:443:100.64.0.4'* ]] || exit 1
    [[ $VALID == yes ]] || exit 60
    echo '{"data":[{"realm":"pam"}]}'
fi
""")
            cli.chmod(0o700)
            for valid, expected in (("no", ["verify"]), ("yes", ["verify", "lookup"])):
                log.write_text("")
                env = {"PATH": tmp + ":" + os.environ["PATH"], "CLOUDFLARE_API_TOKEN": "fixture",
                       "CLOUDFLARE_ZONE_ID": "zone", "VALID": valid, "LOG": str(log)}
                result = subprocess.run(["bash", ROOT / "deploy/dashboard-dns.sh", "home.lab.test", "100.64.0.4"],
                                        timeout=5, env=env, capture_output=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(log.read_text().splitlines(), expected)

    def test_first_join_is_one_use_and_does_not_leave_a_key(self):
        status = {"BackendState": "Running", "CurrentTailnet": {"MagicDNSSuffix": "lab.ts.net"},
                  "Self": {"DNSName": "homelab-pdm.lab.ts.net.", "Tags": ["tag:homelab-pdm"],
                           "TailscaleIPs": ["100.64.0.4"], "Online": True}}
        settings = {"TCP": {"443": {"TCPForward": "127.0.0.1:8443"}}}
        files = []

        def command(*args):
            if args[0] == "up":
                self.assertNotIn("fixture-key", " ".join(args))
                key = Path(args[-1].removeprefix("--auth-key=file:"))
                self.assertEqual(key.read_text(), "fixture-key")
                self.assertEqual(key.parent.stat().st_mode & 0o777, 0o700)
                files.append(key)
            elif args[0] == "status":
                return json.dumps(status if files else {"BackendState": "NeedsLogin"})
            else:
                return json.dumps(settings)

        with patch.object(tailnet.socket, "gethostname", return_value="management"), \
                patch.object(tailnet, "command", side_effect=command), \
                patch.object(tailnet, "TemporaryDirectory", side_effect=lambda **_: TemporaryDirectory()):
            self.assertEqual(tailnet.configure({"role": "management", "suffix": "lab.ts.net", "key": "fixture-key"}),
                             {"address": "100.64.0.4"})
        self.assertEqual(len(files), 1)
        self.assertFalse(files[0].exists())


if __name__ == "__main__":
    unittest.main()
