"""Test external command contracts without a provider account or network."""

from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from credentials import github, local, staging, vault, verify, wizard


class ProviderBoundaries(unittest.TestCase):
    def test_real_clone_domain_sync_leaves_the_index_and_other_changes_alone(self):
        with TemporaryDirectory() as directory, patch.dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull,
                                                         GIT_CONFIG_NOSYSTEM="1"):
            root = Path(directory).resolve()
            with patch.object(local, "ROOT", root), patch.object(wizard, "ROOT", root):
                def git(*args):
                    return local.run("git", *args)

                git("init", "-b", "main")
                git("remote", "add", "origin", "git@github.com:ExampleOwner/other-lab.git")
                self.assertEqual(local.repository(), "ExampleOwner/other-lab")
                path = root / "config/domain"
                path.parent.mkdir()
                original = "upstream.example\n"
                path.write_bytes(original.encode())
                git("add", "config/domain")
                git("-c", "user.email=owner@example.test", "-c", "user.name=Test", "commit", "-m", "Fixture")
                (root / "unrelated").write_bytes(b"keep")
                git("add", "unrelated")
                head = git("rev-parse", "HEAD")
                wizard.save_domain(original, "other.example")
                self.assertEqual(path.read_bytes(), b"other.example\n")
                self.assertEqual(git("rev-parse", "HEAD"), head)
                self.assertEqual(git("diff", "--cached", "--name-only"), "unrelated")
                self.assertEqual(git("diff", "--name-only"), "config/domain")
                for staged in (False, True):
                    if staged:
                        git("add", "config/domain")
                    with self.assertRaisesRegex(local.Stop, "Local config/domain"):
                        wizard.save_domain("other.example\n", "third.example")
                    self.assertEqual(path.read_bytes(), b"other.example\n")

    def test_domain_binding_on_a_later_github_variables_page(self):
        client = github.GitHub.__new__(github.GitHub)
        client.api = Mock(side_effect=[{"total_count": 31, "variables": [{"name": str(i)} for i in range(30)]},
                                       {"total_count": 31, "variables": [{"name": "LAB_DOMAIN"}]}])
        rows = client.list("actions/variables", "variables")
        self.assertEqual(rows[-1]["name"], "LAB_DOMAIN")
        self.assertEqual(client.api.call_args.args[0], "actions/variables?per_page=30&page=2")

    def test_check_passes_only_state_credentials_to_aws(self):
        def item(**fields):
            return {"fields": [{"label": k.replace("_", "-"), "value": v} for k, v in fields.items()]}

        clients = {"client_id": "some-id", "client_secret": "some-secret"}
        items = {"cloudflare": item(api_token="workers", tunnels_token="tunnels"),
                 "dashboards": item(dns_token="zone", **clients),
                 "tailscale": item(**clients), "terraform": item(access_key_id="id", secret_access_key="secret")}
        with patch.dict(os.environ, OP_SERVICE_ACCOUNT_TOKEN="private"), patch.object(verify, "request") as api, \
                patch.object(verify, "verify_client") as oauth, patch.object(subprocess, "run") as aws:
            api.return_value = {"success": True}
            verify.providers(items, "a"*32, "b"*32)
            self.assertEqual([c.kwargs["bearer"] for c in api.call_args_list], ["workers", "workers", "tunnels", "zone"])
            self.assertEqual(oauth.call_count, 2)
            aws.assert_called_once()
            self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", aws.call_args.kwargs["env"])
            self.assertEqual(aws.call_args.kwargs["env"]["AWS_SECRET_ACCESS_KEY"], "secret")
            self.assertNotIn("secret", aws.call_args.args[0])
            self.assertEqual(aws.call_args.kwargs["stdout"], subprocess.DEVNULL)
            api.return_value = {"success": False}
            with self.assertRaises(local.Stop):
                verify.providers(items, "a"*32, "b"*32)
            aws.assert_called_once()

    def test_batch_get_parses_only_complete_json(self):
        for body in ('[{"id":"1"},{"id":"2"}]', '{"id":"1"}\n{"id":"2"}'):
            with patch.object(vault, "run", return_value=body):
                self.assertEqual([i["id"] for i in vault.op("item", "get", "-")], ["1", "2"])
        with patch.object(vault, "run", return_value='{"id":"1"}\nPRIVATE'), self.assertRaises(ValueError) as err:
            vault.op("item", "get", "-")
        self.assertNotIn("PRIVATE", str(err.exception))

    def test_owner_scoped_github_token_performs_only_the_skipped_dispatch(self):
        client = github.GitHub.__new__(github.GitHub)
        client.login, client.repo = "owner", "owner/project"
        client.wait = Mock()
        secret = "github_pat_" + "A"*45
        with patch.object(github, "guide"), patch.object(github, "prompt", return_value=secret), \
                patch.object(github, "request", return_value={"workflow_run_id": 40}) as api:
            self.assertEqual(client.dispatch_token(), secret)
            self.assertEqual(api.call_args.args, ("api.github.com", "/repos/owner/project/actions/workflows/deploy.yml/dispatches"))
            self.assertEqual(api.call_args.kwargs["data"], {"ref": "main", "inputs":
                             {"check_dispatch": "true", "trial": "", "reason": "dispatch check"}})
            client.wait.assert_called_once_with(40, check_only=True)

    def test_ambient_machine_tokens_and_provider_diagnostics_do_not_propagate(self):
        with patch.dict(os.environ, {"OP_SERVICE_ACCOUNT_TOKEN": "foreign", "RCLONE_CONFIG": "ambient",
                                    "OP_SESSION_OTHER": "other", "GITHUB_TOKEN": "secret", "CF_API_TOKEN": "foreign",
                                    "LEGO_DOMAINS": "alien.invalid"}), \
                patch.object(local, "executable", return_value=["fake"]), patch.object(subprocess, "run") as process:
            process.return_value.stdout = b"ok"
            local.run("cf", "zones", "list")
            for key in ("OP_SERVICE_ACCOUNT_TOKEN", "OP_SESSION_OTHER", "RCLONE_CONFIG", "GITHUB_TOKEN",
                        "CF_API_TOKEN", "LEGO_DOMAINS"):
                self.assertNotIn(key, process.call_args.kwargs["env"])
            local.run("op", "vault", "list", env={"OP_SERVICE_ACCOUNT_TOKEN": "test"})
            self.assertNotIn("OP_SESSION_OTHER", process.call_args.kwargs["env"])
            self.assertEqual(process.call_args.kwargs["env"]["OP_SERVICE_ACCOUNT_TOKEN"], "test")

    def test_lego_sends_dns_token_only_to_the_short_lived_client(self):
        terms = "https://letsencrypt.org/documents/terms.pdf"
        lab = Mock()
        lab.get.side_effect = lambda title, field: {"email": "owner@example.com", "dns-token": "sensitive"}[field]
        with patch.object(staging, "executable", return_value=["fake"]), patch.object(staging, "prompt", return_value=""), \
                patch.object(staging, "request", return_value={"meta": {"termsOfService": terms}}), \
                patch.object(staging, "run") as run, patch.object(staging, "validate") as validate:
            for major in (4, 5):
                run.return_value = f"lego version {major}.1.2"
                staging.certificate(lab, "example.com", terms)
                args = run.call_args.args
                self.assertEqual(args[1] if major == 5 else args[-1], "run")
                self.assertIn("backup.staging.example.com", args)
                self.assertNotIn("sensitive", args)
                self.assertEqual(run.call_args.kwargs["env"], {"CF_DNS_API_TOKEN": "sensitive"})
                self.assertFalse(Path(run.call_args.kwargs["cwd"]).exists())
                self.assertEqual(validate.call_args.args[0], "backup.staging.example.com")
            run.reset_mock()
            with self.assertRaises(local.Stop):
                staging.certificate(lab, "example.com", "stale agreement")
            run.assert_not_called()

    @unittest.skipUnless(local.executable("openssl"), "The certificate import needs OpenSSL")
    def test_real_local_certificate_validation_rejects_another_service(self):
        host = "backup.staging.example.com"
        with TemporaryDirectory() as directory:
            path = Path(directory)
            key, chain = path / "key.pem", path / "public.pem"
            local.run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
                      "-keyout", str(key), "-out", str(chain), "-subj", "/CN=" + host,
                      "-addext", "subjectAltName=DNS:" + host, reason="Cannot create disposable TLS certificate.")
            output = StringIO()
            with patch.dict(os.environ, SSL_CERT_FILE=str(chain)), redirect_stdout(output):
                stored = staging.validate(host, chain, key)
                with self.assertRaisesRegex(local.Stop, "single-name"):
                    staging.validate("unrelated.example.com", chain, key)
            self.assertEqual(stored.keys(), {"key-base64", "chain-base64"})
            self.assertNotIn(stored["key-base64"], output.getvalue())
