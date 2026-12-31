"""Exercise private incident delivery with no production files, network or credentials."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import diagnostics as diag
import capacity
import dashboards
import enrollment
import recovery

# Read before setUp clears the environment. A lab's own repository only holds callers.
WORKFLOWS = Path(os.environ.get("HOMELAB_WORKFLOWS", Path(__file__).resolve().parents[1] / ".github/workflows"))
REFERENCE = "42bced4d-4f19-4233-a9b0-21b95d0b7944"
ENV = dict(HOMELAB_REPORT_ERRORS="true", GITHUB_ACTIONS="true", GITHUB_REF="refs/heads/main",
           GITHUB_RUN_ID="12345", GITHUB_RUN_ATTEMPT="2", GITHUB_JOB="deploy", DOMAIN="lab.test", GITHUB_SHA="a"*40,
           DEPLOY_TOKEN="hidden-deployer", PLATFORM_CLIENT_ID="example", PLATFORM_CLIENT_SECRET="hidden-client")


class Delivery(unittest.TestCase):
    def setUp(self):
        diag._hidden.clear()
        self.addCleanup(diag._hidden.clear)
        env = patch.dict(os.environ, {**ENV, "PATH": os.environ["PATH"]}, clear=True)
        env.start()
        self.addCleanup(env.stop)

    @patch("enrollment.enrollment", return_value=json.dumps({"id": REFERENCE}))
    def test_failed_appliance_issue_has_body_id_and_trace_but_public_job_sees_only_reference(self, post):
        with patch("dashboards.http.client.HTTPSConnection") as factory:
            first = io.BytesIO(b'{"access_token":"hidden-oauth"}')
            first.status = 200
            body = {"message": "Missing tag:homelab-issuer", "errors": [{"field": "tags",
                    "message": "not declared\nsecond line hidden-oauth"}],
                    "secret": "hidden-body", "more": "hidden-extra"}
            second = io.BytesIO(json.dumps(body).encode())
            second.status = 400
            second.getheader = {"x-request-id": "abc"}.get
            factory.return_value.getresponse.side_effect = [first, second]
            try:
                dashboards.one_use_key("tag:homelab-pbs")
            except RuntimeError as error:
                public = diag.report("Commission platform", error, "Check permissions.")
            else:
                self.fail("Missing rejection")
        post.assert_called_once()
        domain, token, path, event = post.call_args.args
        self.assertEqual((domain, token, path), ("lab.test", ENV["DEPLOY_TOKEN"], "/diagnostics"))
        self.assertEqual((event["run"], event["attempt"], event["job"]), ("12345", "2", "deploy"))
        for value in ["x-request-id abc", "tag:homelab-issuer", "tag:homelab-pbs", "HTTP 400", "not declared\nsecond line"]:
            self.assertIn(value, event["message"])
        self.assertIn("HTTP 400", public)
        self.assertIn("dashboards.py line", public)
        self.assertIn(REFERENCE, public)
        self.assertIn("homelab logs --lab --run 12345", public)
        self.assertNotIn("hidden-", json.dumps(event) + public)
        self.assertNotIn("tag:", public)

    @patch("enrollment.enrollment", return_value=json.dumps({"id": REFERENCE}))
    def test_inventory_keeps_proxmox_parameter_failure_and_exact_operation(self, post):
        with patch.dict(os.environ, TF_VAR_pve_endpoint="https://host.example.test",
                        TF_VAR_pve_api_token="hidden-client", PVE_CA_FILE="fake"), \
                patch("capacity.ssl.create_default_context"), patch("capacity.HTTPSConnection") as factory:
            response = io.BytesIO(b'{"message":"Permission check failed","errors":{"storage":"Missing Datastore.Audit"},'
                                  b'"data":"hidden-response"}')
            response.status = 403
            response.getheader = {"x-request-id": "abc"}.get
            factory.return_value.getresponse.return_value = response
            try:
                capacity.reader()("nodes/demo/status")
            except ValueError as error:
                public = diag.report("Inventory", error, "Check inventory access.")
            else:
                self.fail("Missing rejection")
        factory.return_value.close.assert_called_once()
        event = post.call_args.args[-1]
        for private in ["GET nodes/demo/status", "Missing Datastore.Audit", "Permission check failed", "x-request-id abc"]:
            self.assertIn(private, event["message"])
            self.assertNotIn(private, public)
        self.assertIn("HTTP 403", public)
        self.assertNotIn("hidden-", json.dumps(event) + public)

    def test_command_color_sequences_do_not_split_secrets(self):
        self.assertEqual(diag.clean("denied hidden-\x1b[31mclient\x1b[0m\nagain"), "denied [redacted]\nagain")

    def test_remote_process_errors_include_child_stderr_and_no_argv_or_stdout(self):
        source = """
import subprocess, sys
subprocess.run([sys.executable, "-c", "import sys;print('hidden-stdout'); print('useful reason',file=sys.stderr);sys.exit(9)",
                "hidden-argv"], capture_output=True, check=True)
"""
        result = subprocess.run([sys.executable, "-IB", "-c", diag.remote(source)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("useful reason", result.stderr)
        self.assertIn("exit 9", result.stderr)
        self.assertIn('File "<string>", line 3', result.stderr)
        self.assertNotIn("hidden-", result.stderr + result.stdout)

    def test_partial_vault_failure_and_cleanup_preserve_both_causes_without_inputs(self):
        error = subprocess.CalledProcessError(1, ["op", "hidden-argv"], output=b"hidden-output",
            stderr=b"Vault is locked\nsee owner hidden-template hidden-client\npassword=hidden-pass\nBearer hidden-bearer")
        try:
            with patch("recovery.subprocess.run", side_effect=error):
                try:
                    recovery.op("ignored", "edit", template={"fields": [{"value": "hidden-template"}]})
                finally:
                    raise TimeoutError("cleanup failed")
        except TimeoutError as exc:
            private = diag.describe(exc)
        self.assertIn("Vault is locked\nsee owner", private)
        self.assertIn("1Password item edit", private)
        self.assertIn("cleanup failed", private)
        self.assertNotIn("hidden-", private)

    @patch("enrollment.enrollment")
    def test_no_network_from_a_trial_other_branch_or_unconfigured_job(self, post):
        for change in ({"LIVE_TEST": "1"}, {"TRIAL": "123-1"}, {"TEST_HOST": "trial"},
                       {"GITHUB_REF": "refs/pull/1/merge"}, {"GITHUB_ACTIONS": ""}, {"HOMELAB_REPORT_ERRORS": ""}):
            with patch.dict(os.environ, change):
                self.assertIn("No private upload", diag.report("Deploy", ValueError("internal"), "Check."))
        for domain, shown in (("lab.test", True), ("lab.example.com", False), ("lab.test.example.com", False)):
            with patch.dict(os.environ, DOMAIN=domain, HOMELAB_TEST_DETAILS="true", LIVE_TEST="1"), \
                    patch("sys.stderr", new_callable=io.StringIO) as err:
                self.assertNotIn("internal", diag.report("Deploy", ValueError("internal"), "Check."))
                self.assertEqual("internal" in err.getvalue(), shown)
        post.assert_not_called()

    @patch("enrollment.enrollment", side_effect=OSError("hidden-connection"))
    def test_private_delivery_outage_is_visible_without_swallowing_original_failure(self, post):
        error = subprocess.TimeoutExpired(["op", "hidden-args"], 60, stderr=b"unlocked too late")
        result = diag.report("Get login", error, "Check.")
        self.assertIn("TimeoutExpired after 60s", result)
        self.assertIn("delivery failed", result)
        self.assertNotIn("hidden-", result)
        self.assertIn("unlocked too late", diag.describe(error))

    @patch("enrollment.enrollment", side_effect=OSError("Worker unavailable"))
    def test_state_fallback_only_uses_existing_scoped_credentials(self, post):
        def put(args, **kwargs):
            body = json.loads(Path(args[-1]).read_text())
            self.assertIn("deploy failure", body["message"])
            self.assertIn("Worker unavailable", body["delivery"])
            self.assertNotIn("hidden-", json.dumps(body))
            self.assertEqual(set(kwargs["env"]), {"PATH", "AWS_EC2_METADATA_DISABLED", "AWS_DEFAULT_REGION",
                              "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3"})
        with patch.dict(os.environ, AWS_ACCESS_KEY_ID="hidden-state", AWS_SECRET_ACCESS_KEY="hidden-private",
                        AWS_ENDPOINT_URL_S3="https://objects.example.test"), patch("subprocess.run", side_effect=put):
            result = diag.report("Deploy", RuntimeError("deploy failure hidden-deployer"), "Check.")
        self.assertIn("homelab-state/diagnostics/jobs/12345-2/deploy-Deploy.json", result)

    @patch("enrollment.enrollment")
    def test_bootstrap_bypasses_worker_and_large_diagnostics_keep_a_full_copy(self, post):
        post.return_value = json.dumps({"id": REFERENCE, "truncated": True})
        with patch.dict(os.environ, AWS_ACCESS_KEY_ID="hidden-state", AWS_SECRET_ACCESS_KEY="hidden-private",
                        AWS_ENDPOINT_URL_S3="https://objects.example.test"), patch("diagnostics.save_state") as save:
            save.return_value = "Private file."
            self.assertEqual(diag.send("Credential check", "before publish hidden-client", state_only=True), "Private file.")
            post.assert_not_called()
            self.assertNotIn("hidden-", save.call_args.args[0]["message"])
            large = "begin\n" + "x" * (2 * 1024 * 1024) + "\nend"
            receipt = diag.send("Deploy", large)
            self.assertIn("per-error limit", receipt)
            self.assertEqual(save.call_args.args[0]["message"], large)
            self.assertEqual(save.call_count, 2)
            post.assert_called_once()

    def test_command_id_reaches_records_and_the_worker_only_when_valid(self):
        for command, expected in (("0123456789ab", "0123456789ab"), ("", None), ("0123456789AB", None), ("x\r\nEvil: 1", None)):
            with patch.dict(os.environ, HOMELAB_COMMAND=command), patch("enrollment.http.client.HTTPSConnection") as conn:
                response = conn.return_value.getresponse.return_value
                response.status = 200
                response.read.return_value = json.dumps({"id": REFERENCE}).encode()
                diag.send("Deploy", "failed")
                request = conn.return_value.request.call_args.kwargs
                self.assertEqual(request["headers"].get("X-Homelab-Command"), expected)
                # The Worker refuses any other field with HTTP 400.
                self.assertEqual(set(json.loads(request["body"])), {"action", "message", "run", "attempt", "job", "commit"})
                saved = {}
                with patch("subprocess.run", side_effect=lambda args, **_: saved.update(json.loads(Path(args[-1]).read_text()))), \
                        patch.dict(os.environ, AWS_ACCESS_KEY_ID="id", AWS_SECRET_ACCESS_KEY="key", AWS_ENDPOINT_URL_S3="https://r2.test"):
                    diag.send("Deploy", "failed", state_only=True)
                self.assertEqual(saved.get("command"), expected)

    def test_first_activation_and_tunnel_errors_have_a_private_destination(self):
        text = (WORKFLOWS / "deploy.yml").read_text(encoding="utf-8")
        forward = text[text.index("- &reporting-step"):text.index("- name: Remove temporary recovery hashes")]
        for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3"):
            self.assertIn(name + ": ", forward)
        tunnel = text[text.index("- name: Reconcile the declared Cloudflare tunnels"):]
        self.assertIn("HOMELAB_REPORT_ERRORS: 'true'", tunnel[:tunnel.index("- *reporting-login")])
        self.assertIn("if: failure() && env.HOMELAB_ERROR_QUEUED == 'true'\n", text)

    @patch("enrollment.enrollment")
    def test_failure_before_deployment_credentials_only_queues_a_private_file(self, post):
        with tempfile.TemporaryDirectory() as folder, patch.dict(os.environ, DEPLOY_TOKEN="", RUNNER_TEMP=folder,
                                                                 GITHUB_ENV=str(Path(folder, "github"))):
            self.assertIn("Queued", diag.report("Prepare logins", ValueError("login detail hidden-client"), "Check."))
            path = Path(folder, "homelab-error.json")
            if os.name != "nt":
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertIn("login detail", path.read_text())
            self.assertNotIn("hidden-client", path.read_text())
            self.assertIn("HOMELAB_ERROR_QUEUED=true", Path(folder, "github").read_text())
            post.assert_not_called()

    def test_enrollment_response_preserves_id_and_reason_without_returning_body_to_public_handler(self):
        response = io.BytesIO(b'{"error":"request already reserved"}')
        response.status = 409
        response.getheader = {"x-homelab-error": REFERENCE}.get
        with patch("enrollment.http.client.HTTPSConnection") as conn:
            conn.return_value.getresponse.return_value = response
            with self.assertRaises(RuntimeError) as caught:
                enrollment.enrollment("lab.test", "hidden-token", "/power/first")
        self.assertNotIn("already reserved", str(caught.exception))
        self.assertIn("already reserved", diag.describe(caught.exception))
        self.assertIn(REFERENCE, diag.describe(caught.exception))


if __name__ == "__main__":
    unittest.main()
