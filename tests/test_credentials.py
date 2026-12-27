"""Run the owner command with disposable, in-memory provider accounts."""

from contextlib import ExitStack, redirect_stdout, redirect_stderr
from copy import deepcopy
from io import StringIO
import base64
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs

from credentials import access, cloudflare, drive, github, issuance, local, staging, tailnet, vault, verify, wizard


DOMAIN = "example.test"
REPO = "owner/homelab"
PRIVATE = "NEVER_ECHO"


class Passwords:
    def __init__(self):
        self.vaults, self.items, self.writes = [], {}, []
        self.lost = None

    def __call__(self, *args, data=None):
        assert PRIVATE not in " ".join(args)
        if args == ("whoami",):
            return {"email": "my-vault@example.test", "account_uuid": PRIVATE}
        if args[0] == "vault":
            if args[1] == "list":
                return deepcopy(self.vaults)
            if args[1] == "get":
                return next(v for v in self.vaults if v["name"] == args[2])
            assert args[1] == "create"
            current = {"name": args[2], "id": chr(97 + len(self.vaults)) * 26}
            self.writes.append(("vault", current["name"]))
            self.vaults.append(current)
            return current
        assert args[0] == "item"
        key = args[args.index("--vault") + 1]
        items = self.items.setdefault(key, {})
        if args[1] == "list":
            return deepcopy(list(items.values()))
        if args[1] == "get":
            if args[2] == "-":
                assert all(i["vault"]["id"] == key for i in data)
                return deepcopy([items[i["id"]] for i in data])
            return deepcopy(next(i for i in items.values() if args[2] in (i["title"], i["id"])))
        assert args[1] in ("create", "edit")
        item = deepcopy(data)
        if args[1] == "create":
            assert args[2] == "-"
            item.update(id=f"{len(items):026d}", vault={"id": key}, version=0)
        else:
            assert item["version"] == items[args[2]]["version"]
        item["version"] += 1
        for field in item["fields"]:
            field.setdefault("id", field["label"])
        items[item["id"]] = item
        self.writes.append((args[1], item["title"]))
        if item["title"] == self.lost:
            self.lost = None
            raise local.Stop("Lost reply")
        return deepcopy(item)


def remote(project):
    return (f"[gdrive]\ntype = drive\nscope = drive.file\nclient_id = {project}-abc.apps.googleusercontent.com\n"
            f'client_secret = {PRIVATE}\ntoken = {{"refresh_token":"test-{project}"}}\n')


class Providers(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.out = StringIO()
        self.stack.enter_context(redirect_stdout(self.out))
        self.stack.enter_context(redirect_stderr(self.out))
        self.addCleanup(self.safe_output)
        self.op = Passwords()
        self.envs, self.repo_vars, self.buckets = {}, {}, set()
        self.tokens, self.keys, self.messages, self.jobs = {}, {}, [], {}
        self.access, self.visible, self.certs, self.changes = {}, {}, [], []
        self.zones = [{"name": DOMAIN, "status": "active", "id": "c"*32, "account": {"id": "a"*32}}]
        self.online, self.fail_check, self.lose_deploy, self.fail_deploy = False, False, False, False
        self.fleet = {"lab": {"name": "lab", "generation": 1, "state": "verified", "address": "100.65.2.3"}}
        self.enrollment = self.stack.enter_context(patch("deploy.enrollment.enrollment", return_value={"hosts": self.fleet}))
        self.marker, self.readable, self.wrong_scope = "", False, False
        self.status = {"BackendState": "Running", "CurrentTailnet": {"MagicDNSSuffix": "lab.ts.net"},
                       "Self": {"ID": "node", "UserID": 123}, "User": {"123": {"LoginName": "owner@lab.test"}}}

        def mock(obj, name, **kwargs):
            return self.stack.enter_context(patch.object(obj, name, **kwargs))

        self.origin = mock(wizard, "repository", return_value=REPO)
        mock(wizard, "executable", return_value=["synthetic"])
        root = Path(self.stack.enter_context(TemporaryDirectory())).resolve()
        mock(wizard, "ROOT", new=root)
        self.path = root / "config/domain"
        self.path.parent.mkdir()
        self.path.write_text(DOMAIN + "\n", encoding="utf-8")
        self.git = mock(local, "run", return_value="")
        mock(wizard, "op", new=self.op)
        mock(vault, "op", new=self.op)
        mock(vault, "run", side_effect=self.account)
        mock(github.GitHub, "api", side_effect=self.api)
        mock(github, "run", side_effect=self.secret)
        mock(github.GitHub, "dispatch_token", side_effect=lambda: PRIVATE + vault.password())
        mock(cloudflare, "cf", side_effect=self.cf)
        mock(tailnet, "run", side_effect=lambda *args: json.dumps(self.status))
        mock(tailnet, "request", side_effect=self.ts)
        mock(tailnet.Tailnet, "authorize", new=lambda client, staging=False: setattr(client, "token", PRIVATE))
        mock(drive, "request", side_effect=self.google)
        mock(drive, "authorize", side_effect=lambda name, _: remote(
            {"production VM backups": 111, "disposable installer and backup tests": 222,
             "interactive staging": 333}[name]).replace("test-", vault.password() + "-"))
        mock(staging, "cf", side_effect=self.cf)
        mock(staging, "certificate", side_effect=lambda *_: {"chain-base64": PRIVATE, "key-base64": PRIVATE + vault.password()})
        mock(access, "request", return_value={"meta": {"termsOfService": "https://letsencrypt.org/documents/test.pdf"}})
        mock(access, "public_key", return_value="ssh-ed25519 AAAA")
        mock(access, "run", return_value="256 SHA256:AAAA test key")
        mock(verify, "providers")
        mock(access, "prompt", return_value="")
        self.prompt = mock(local, "prompt", return_value="yes")
        mock(local.webbrowser, "open", side_effect=AssertionError("unexpected browser access"))
        mock(issuance, "guide")
        mock(issuance, "prompt", return_value="retired")
        mock(github, "guide")
        mock(local.subprocess, "run", side_effect=AssertionError("unexpected external process"))
        mock(local.http.client, "HTTPSConnection", side_effect=AssertionError("unexpected network"))

    def safe_output(self):
        self.assertNotIn(PRIVATE, self.out.getvalue())
        self.assertNotIn("otpauth://", self.out.getvalue())
        for items in self.op.items.values():
            for item in items.values():
                for f in item["fields"]:
                    if f["type"] in ("CONCEALED", "OTP") and len(f["value"]) > 12:
                        self.assertNotIn(f["value"], self.out.getvalue())

    def account(self, tool, *args, **kwargs):
        assert tool == "op" and args[:2] == ("service-account", "create") and "--raw" in args
        self.changes.append(("service", args))
        token = "ops_" + vault.password()
        names = [args[i + 1].split(":")[0] for i, v in enumerate(args) if v == "--vault"]
        self.access[token] = [v for v in self.op.vaults if v["name"] in names]
        return token

    def secret(self, tool, *args, data=None, env=None, **kwargs):
        if tool == "op":
            return json.dumps(self.access[env["OP_SERVICE_ACCOUNT_TOKEN"]])
        assert args[:2] == ("secret", "set") and data and data not in args
        name = args[args.index("--env") + 1]
        self.changes.append(("secret", name, args[2]))
        if args[2] in ("OP_SERVICE_ACCOUNT_TOKEN", "STAGING_VAULT_TOKEN"):
            self.visible[name] = self.access[data]
        self.envs[name]["secrets"][args[2]] = str(len(self.changes))

    def api(self, path, method="GET", data=None):
        path = path.split("?")[0]
        if method != "GET":
            self.changes.append((method, path))

        def listing(key, rows):
            return {key: rows, "total_count": len(rows)}

        if path == "/user":
            return {"login": REPO.split("/")[0]}
        if path == "contents/hosts.json":
            return {"type": "file", "encoding": "base64", "content": base64.b64encode(b'{"lab":{"generation":1}}')}
        if path == "":
            return {"full_name": REPO, "owner": {"login": REPO.split("/")[0]}, "permissions": {"admin": True},
                    "default_branch": "main"}
        if path == "environments":
            return listing("environments", [{"name": n} for n in self.envs])
        if path.startswith("actions/workflows/"):
            name = path.split("/")[2]
            if path.endswith("dispatches"):
                number = len(self.jobs) + 1
                inputs = data["inputs"]
                label = "Credential check" if name == "credentials.yml" else "Credential rollout"
                if name == "credentials.yml":
                    self.job(inputs)
                self.jobs[number] = {"id": number, "event": "workflow_dispatch", "head_branch": "main",
                                     "path": ".github/workflows/" + name, "status": "completed", "run_attempt": 1,
                                     "actor": {"login": REPO.split("/")[0]}, "display_title": label + " " + inputs["receipt"],
                                     "conclusion": "failure" if self.fail_check or
                                     self.fail_deploy and name == "deploy.yml" else "success"}
                if self.lose_deploy and name == "deploy.yml":
                    self.lose_deploy = False
                    raise local.Stop("Lost dispatch response")
                return {"workflow_run_id": number}
            if path.endswith("/runs"):
                return {"workflow_runs": list(self.jobs.values())}
            return {"path": ".github/workflows/" + name, "state": "active"}
        if path.startswith("actions/runs/"):
            if path.endswith("/jobs"):
                return listing("jobs", [{"name": n, "conclusion": "success"} for n in ("verify", "deploy (deploy)")])
            return self.jobs[int(path.split("/")[-1])]
        if path == "actions/variables":
            if method == "POST":
                assert data["name"] not in self.repo_vars
                self.repo_vars[data["name"]] = data["value"]
                return {}
            return listing("variables", [{"name": k, "value": v} for k, v in self.repo_vars.items()])
        if path == "actions/variables/LAB_DOMAIN":
            return {"name": "LAB_DOMAIN", "value": self.repo_vars["LAB_DOMAIN"]}
        if path == "actions/secrets":
            return listing("secrets", [])
        _, name, *parts = path.split("/")
        if not parts:
            if method == "PUT":
                self.envs[name] = {"policy": data, "variables": {}, "secrets": {}, "rules": []}
            return self.envs[name]["policy"]
        env = self.envs[name]
        if parts[0] == "deployment-branch-policies":
            if data:
                env["rules"].append(data)
            return listing("branch_policies", env["rules"])
        values = env[parts[0]]
        if data:
            values[data["name"]] = data["value"]
            return {}
        key = "value" if parts[0] == "variables" else "updated_at"
        if len(parts) > 1:
            return {"name": parts[1], key: values[parts[1]]}
        return listing(parts[0], [{"name": k, key: v} for k, v in values.items()])

    def job(self, inputs):
        target = inputs["target"]
        variables = self.repo_vars | self.envs[target]["variables"]
        env = {"TARGET": target, "TICKET": inputs["ticket"], "GITHUB_REPOSITORY": REPO,
               "VAULT": variables.get("OP_VAULT", ""), **variables}
        visible = self.visible[target]

        def service(*args):
            return visible if args[:2] == ("vault", "list") else self.op(*args)

        with patch.dict(os.environ, env, clear=True), patch.object(verify, "op", new=service):
            verify.verify()

    def cf(self, *args, account=None):
        if args[:2] == ("zones", "list"):
            if "--name" in args:
                return [row for row in self.zones if row["name"] == args[-1]]
            assert args[2:8] == ("--status", "active", "--order", "name", "--per-page", "50")
            page = int(args[args.index("--page") + 1])
            return self.zones[50*(page-1):50*page]
        if args[:2] == ("dns", "records"):
            if args[2] == "create":
                self.certs.append(json.loads(args[-1]))
            return self.certs
        assert account == "a"*32
        if args[:3] == ("workers", "scripts", "search"):
            return [{"script_name": "homelab-enroll"}] if self.online else []
        if args[:3] == ("accounts", "tokens", "permission-groups"):
            return [{"id": str(i), "name": n} for i, n in enumerate(
                ["Workers Scripts Write", "DNS Write", "Zone Read", "Workers Routes Write",
                 "Workers R2 Storage Bucket Item Write", "Cloudflare Tunnel Write", "Workers R2 Storage Write"])]
        if args[:2] == ("r2", "buckets"):
            if args[2] == "list":
                return {"buckets": [{"name": b} for b in self.buckets]}
            self.buckets.add(args[-1])
            return {"name": args[-1]}
        assert args[:2] == ("accounts", "tokens")
        if args[2] == "list":
            return list(self.tokens.values())
        if args[2] == "create":
            identifier = f"{len(self.changes):032x}"
            self.changes.append(("cf-token", args[4]))
            self.tokens[identifier] = {"id": identifier, "status": "active", "name": args[4],
                                       "policies": json.loads(args[-1])}
            return dict(self.tokens[identifier], value=PRIVATE + vault.password())
        if args[2] == "get":
            return self.tokens[args[3]]
        assert args[2] == "delete" and args[-1] == "--force"
        self.changes.append(("revoke", args[3]))
        return self.tokens.pop(args[3])

    def ts(self, host, url, *, method="GET", data=None, **kwargs):
        assert host == "api.tailscale.com"
        if url.endswith("/oauth/token"):
            return {"access_token": PRIVATE}
        if "vip-services" in url:
            if method == "PUT":
                self.messages.append(data)
            if url.endswith("/vip-services"):
                return {"vipServices": self.messages}
            return self.messages[0] | {"addrs": ["100.64.2.1"]}
        if url.endswith("/keys?all=true"):
            return {"keys": list(self.keys.values())}
        if method == "POST":
            identifier = f"test{len(self.changes)}"
            self.changes.append(("tailscale", identifier))
            self.keys[identifier] = {**data, "id": identifier, "audience": "aud-" + identifier}
            return {**self.keys[identifier], "key": PRIVATE + vault.password()}
        key = url.split("/")[-1]
        if method == "DELETE":
            self.changes.append(("revoke", key))
            return self.keys.pop(key)
        return self.keys[key]

    def google(self, host, url, *, bearer=None, data=None, method="GET", **kwargs):
        if url == "/token":
            return {"access_token": parse_qs(data)["client_id"][0]}
        if url == "/tokeninfo":
            return {"aud": bearer, "scope": "drive" if self.wrong_scope else drive.SCOPE}
        if "about?" in url:
            return {"user": {"permissionId": "same-google-owner"}}
        if method == "POST":
            self.marker = "private-marker"
            return {"id": self.marker}
        if "files?" in url:
            return {"files": [{"id": self.marker, "ownedByMe": True}] if self.marker else []}
        if bearer.startswith("333") and not self.readable:
            return None
        return {"id": self.marker, "trashed": False}

    def execute(self, *args):
        wizard.execute(wizard.arguments(args))

    def state(self):
        return deepcopy((self.op.vaults, self.op.items, self.op.writes, self.changes, self.jobs,
                         self.envs, self.tokens, self.keys, self.messages, self.certs, self.buckets,
                         self.repo_vars, self.path.read_bytes()))

    def test_empty_plan_setup_and_second_pass_without_writes(self):
        before = self.state()
        self.execute("plan", "--staging")
        self.execute("setup", "--dry-run", "--staging")
        self.assertEqual(before, self.state())
        self.execute("setup", "--staging")
        self.assertEqual(len(self.op.vaults), 3)
        self.assertEqual(len(self.jobs), 2)
        self.assertEqual(len(self.tokens), 4)
        self.assertEqual(len(self.keys), 4)
        self.assertEqual(self.buckets, cloudflare.BUCKETS)
        self.assertEqual(len(self.messages), 1)
        self.assertEqual(len(self.certs), 1)
        self.assertEqual(len(self.op.items["a"*26]), len(wizard.LAB) + 1)
        self.assertFalse(self.op.items.get("b"*26))
        for name, env in self.envs.items():
            self.assertEqual(env["rules"], [{"name": "main", "type": "branch"}])
            self.assertTrue(any(k.get("subject") == f"repo:{REPO}:environment:{name}" for k in self.keys.values()))
            self.assertFalse(any(key.startswith("LAB_") for key in env["variables"]))
        self.assertEqual(self.repo_vars, {"LAB_DOMAIN": DOMAIN})
        after = self.state()
        self.execute("setup", "--staging")
        self.execute("plan")
        self.execute("rotate", "all", "--dry-run", "--staging")
        self.assertEqual(after, self.state())

    @patch(__name__ + ".REPO", "Another-Owner/Their-Private-Cloud")
    def test_fork_selects_its_own_zone_and_pins_it_for_future_clones(self):
        self.origin.return_value = REPO.lower()
        original = self.zones[0]
        self.zones += [dict(original, name="alpha.test", id="b"*32),
                       dict(original, name="pending.test", status="pending")]
        self.path.write_text("upstream.example\n", encoding="utf-8")
        self.prompt.side_effect = lambda message: "2" if "domain name" in message else "yes"
        before = self.state()
        self.execute("plan", "--staging")
        self.execute("setup", "--staging", "--dry-run")
        self.assertEqual(before, self.state())
        preview = self.out.getvalue()
        for item in (REPO, "my-vault@example.test", "1. alpha.test", "2. " + DOMAIN,
                     DOMAIN + "-staging", DOMAIN + "-recovery",
                     "https://home.", "https://backup.", "https://enroll.", "https://backup.staging."):
            self.assertIn(item, preview)
        for other in ("pending.test", "upstream.example"):
            self.assertNotIn(other, preview)
        self.execute("setup", "--staging")
        self.assertEqual(self.path.read_bytes(), (DOMAIN + "\n").encode())
        self.assertEqual(self.repo_vars, {"LAB_DOMAIN": DOMAIN})
        self.assertEqual(self.envs["production"]["variables"]["OP_VAULT"], DOMAIN)
        self.assertEqual(self.envs["staging"]["variables"]["STAGING_VAULT"], DOMAIN + "-staging")
        self.assertEqual(self.certs[0]["name"], "backup.staging." + DOMAIN)
        self.assertEqual([v["name"] for v in self.op.vaults], [DOMAIN, DOMAIN + "-recovery", DOMAIN + "-staging"])
        self.assertEqual({k["subject"] for k in self.keys.values() if "subject" in k},
                         {f"repo:{REPO}:environment:{name}" for name in ("production", "staging")})
        self.prompt.reset_mock()
        self.execute("setup", "--staging")
        self.prompt.assert_not_called()
        after = self.state()
        # A fresh clone might not include the owner's uncommitted local domain yet.
        self.path.write_text("upstream.example\n", encoding="utf-8")
        with self.assertRaisesRegex(local.Stop, "synchronize"):
            self.execute("rotate", "access")
        self.execute("setup", "--staging")
        self.assertEqual(after, self.state())
        self.assertEqual(self.prompt.call_count, 1)  # only the apply confirmation

    def test_first_domain_consent_and_local_edits_are_respected(self):
        self.path.write_text("upstream.example\n", encoding="utf-8")
        before = self.state()
        self.prompt.return_value = "no"
        with self.assertRaisesRegex(local.Stop, "Stopped"):
            self.execute("setup")
        self.assertEqual(before, self.state())
        self.assertEqual(self.prompt.call_count, 1)
        self.git.return_value = " M config/domain"
        with self.assertRaisesRegex(local.Stop, "Local config/domain"):
            self.execute("setup")
        self.assertEqual(before, self.state())
        self.git.return_value = ""

        def edit_during_confirmation(message):
            self.path.write_text("my-edit.example\n", encoding="utf-8")
            return "yes"

        self.prompt.side_effect = edit_during_confirmation
        with self.assertRaisesRegex(local.Stop, "Local config/domain"):
            self.execute("setup")
        self.assertEqual(before[:-1], self.state()[:-1])
        self.assertEqual(self.path.read_text(), "my-edit.example\n")

    def test_refuse_invalid_domain_choices_and_conflicting_pins_before_writes(self):
        first = self.zones[0]
        self.prompt.return_value = "0"
        for zones, error in (([], "No active"), ([first, first], "Ambiguous"),
                             ([dict(first, name="bad\nname.test")], "invalid"),
                             ([first, dict(first, name="other.test", id="b"*32)], "Select one")):
            self.zones = zones
            before = self.state()
            with self.assertRaisesRegex(local.Stop, error):
                self.execute("setup")
            self.assertEqual(before, self.state())
        self.repo_vars["LAB_DOMAIN"] = DOMAIN
        self.prompt.return_value = "yes"
        self.execute("setup", "--staging")
        self.envs["staging"]["variables"]["LAB_DOMAIN"] = "other.test"
        before = self.state()
        with self.assertRaisesRegex(local.Stop, "differs"):
            self.execute("setup", "--staging")
        self.assertEqual(before, self.state())
        self.envs["staging"]["variables"].pop("LAB_DOMAIN")
        self.zones = self.zones[1:]
        before = self.state()
        with self.assertRaisesRegex(local.Stop, "configured domain"):
            self.execute("setup")
        self.assertEqual(before, self.state())

    def test_legacy_names_and_existing_service_account_survive_setup_and_rotation(self):
        for name in ("production", "staging"):
            github.GitHub(REPO).inspect(name).prepare()
        original = [self.op("vault", "create", name) for name in ("My Lab", "Escrow", "homelab-staging")]
        self.envs["production"]["variables"].update(OP_VAULT="My Lab", RECOVERY_VAULT_ID=original[1]["id"])
        self.envs["staging"]["secrets"]["STAGING_VAULT_TOKEN"] = "existing"
        self.visible["staging"] = [original[2]]
        self.zones.append(dict(self.zones[0], name="other.test", id="b"*32))
        self.execute("setup", "--staging")
        self.assertEqual(self.op.vaults, original)
        self.assertEqual(self.envs["staging"]["variables"]["STAGING_VAULT"], "homelab-staging")
        self.assertEqual(self.envs["staging"]["secrets"]["STAGING_VAULT_TOKEN"], "existing")
        self.assertEqual(self.envs["production"]["variables"]["OP_VAULT"], "My Lab")
        self.execute("rotate", "staging")
        after = self.state()
        self.execute("setup", "--staging")
        self.assertEqual(self.state(), after)

    def test_unrelated_legacy_vault_is_not_adopted_and_missing_staging_stops(self):
        unused = self.op("vault", "create", "homelab-staging")
        self.execute("setup")
        self.execute("setup", "--staging")
        self.assertFalse(self.op.items.get(unused["id"]))
        self.assertEqual(self.visible["staging"][0]["name"], DOMAIN + "-staging")
        self.op.vaults.pop()
        before = self.state()
        with self.assertRaisesRegex(local.Stop, "staging vault"):
            self.execute("setup", "--staging")
        self.assertEqual(before, self.state())

    def test_interrupted_setup_reuses_pinned_zone_before_first_vault_write(self):
        self.path.write_text("upstream.example\n", encoding="utf-8")
        self.zones.append(dict(self.zones[0], name="other.test", id="b"*32))
        self.prompt.side_effect = [DOMAIN.upper(), "yes"]
        with patch.object(wizard, "save_domain", side_effect=OSError), self.assertRaises(OSError):
            self.execute("setup")
        self.assertEqual(self.repo_vars, {"LAB_DOMAIN": DOMAIN})
        self.assertFalse(self.op.writes)
        self.assertEqual(self.path.read_text(), "upstream.example\n")
        self.prompt.side_effect = None
        self.prompt.reset_mock()
        self.execute("setup")
        self.assertEqual(self.path.read_text(), DOMAIN + "\n")
        self.assertFalse(any("domain name" in c.args[0] for c in self.prompt.call_args_list))

    def test_second_page_choice_and_changed_cloudflare_identity(self):
        original = self.zones[0]
        self.zones = [dict(original, name=f"another-{i}.example", id=f"{i:032x}") for i in range(50)] + [original]
        self.prompt.side_effect = lambda message: "51" if "domain name" in message else "yes"
        self.assertEqual(cloudflare.choose_domain(), (DOMAIN, original["id"]))
        before = self.state()
        with patch.object(cloudflare, "choose_domain", return_value=(DOMAIN, "d"*32)):
            with self.assertRaisesRegex(local.Stop, "zone changed"):
                self.execute("setup")
        self.assertEqual(before, self.state())

    def test_protected_verification_requires_matching_domain_and_environment_vault(self):
        self.execute("setup", "--staging")
        for target, setting in (("production", "OP_VAULT"), ("staging", "STAGING_VAULT")):
            vault_id = self.visible[target][0]["id"]
            item = self.op("item", "get", vault.METADATA, "--vault", vault_id)
            ticket = json.loads(vault.read_field(item, "homelab-check"))["ticket"]
            inputs = {"target": target, "ticket": ticket}
            self.job(inputs)
            with patch.dict(self.repo_vars, LAB_DOMAIN="another.example"), self.assertRaises(local.Stop):
                self.job(inputs)
            variables = self.envs[target]["variables"]
            with patch.dict(variables, {setting: ""}), self.assertRaises(local.Stop):
                self.job(inputs)

    def test_lost_vault_create_reply_resumes_without_duplicate_token(self):
        self.op.lost = "cloudflare"
        with self.assertRaisesRegex(local.Stop, "Lost reply"):
            self.execute("setup")
        self.assertEqual(len(self.tokens), 1)
        self.execute("setup")
        self.assertEqual(len(self.tokens), 4)
        self.assertEqual(len(self.op.items["a"*26]), len(wizard.LAB) + 1)

    def test_rollout_does_not_retire_old_tokens_on_failure_or_create_more_on_retry(self):
        self.execute("setup")
        self.online = True
        self.repo_vars["LAB_ENABLED"] = "true"
        old = set(self.tokens)
        self.fail_check = True
        with self.assertRaises(github.Failed):
            self.execute("rotate", "cloudflare")
        self.assertEqual(len(self.tokens), 8)
        self.assertTrue(old <= self.tokens.keys())
        self.assertFalse(any(change[0] == "revoke" for change in self.changes))
        with self.assertRaisesRegex(local.Stop, "Resume"):
            self.execute("rotate", "access")
        replacements = set(self.tokens) - old
        self.fail_check = False
        self.execute("rotate")
        self.assertEqual(set(self.tokens), replacements)
        self.assertTrue(any(job["path"].endswith("/deploy.yml") for job in self.jobs.values()))
        after = self.state()
        self.execute("setup")
        self.assertEqual(after, self.state())

    def test_staging_only_rotation_cannot_launch_a_production_job(self):
        self.execute("setup", "--staging")
        self.repo_vars["LAB_ENABLED"] = "true"
        self.online = True
        self.jobs.clear()
        with patch.object(self, "job", wraps=self.job) as verified:
            self.execute("rotate", "staging")
        self.assertEqual(verified.call_count, 1)
        self.assertEqual(verified.call_args.args[0]["target"], "staging")
        self.assertEqual(len(self.jobs), 1)
        self.enrollment.assert_not_called()

    def test_routine_rotation_only_touches_selected_credentials(self):
        self.execute("setup", "--staging")
        prior = deepcopy(self.op.items)
        self.execute("rotate", "access")
        changed = {entry["title"] for vid, items in self.op.items.items() for k, entry in items.items()
                   if entry != prior[vid][k]}
        self.assertEqual(changed, {vault.METADATA, "deploy-token", "installer", "monitoring"})
        self.assertEqual(set(self.op.items["a"*26]), set(prior["a"*26]))
        self.assertFalse(any(job["path"].endswith("/deploy.yml") for job in self.jobs.values()))
        self.execute("rotate", "tailscale")
        self.assertEqual(len(self.keys), 4)

    def test_foreign_worker_and_wildcard_branch_fail_before_writes(self):
        self.execute("setup")
        self.online = True
        before = self.state()
        with self.assertRaisesRegex(local.Stop, "disagree"):
            self.execute("rotate")
        self.assertEqual(before, self.state())
        self.envs["production"]["rules"][0]["name"] = "*"
        before = self.state()
        with self.assertRaisesRegex(local.Stop, "main"):
            self.execute("setup")
        self.assertEqual(before, self.state())

    def test_google_rejects_broader_scope_and_readable_sentinel(self):
        self.execute("setup", "--staging")
        self.wrong_scope = True
        with self.assertRaisesRegex(local.Stop, "additional scopes"):
            self.execute("setup")
        self.wrong_scope, self.readable = False, True
        with self.assertRaisesRegex(local.Stop, "isolation"):
            self.execute("setup", "--staging")

    def test_tampered_versions_fail_the_protected_check(self):
        self.execute("setup")
        proof = self.op("item", "get", vault.METADATA, "--vault", "a"*26)
        ticket = json.loads(vault.read_field(proof, "homelab-check"))["ticket"]
        self.job({"target": "production", "ticket": ticket})
        next(i for i in self.op.items["a"*26].values() if i["title"] == "installer")["version"] += 1
        with self.assertRaises(local.Stop):
            self.job({"target": "production", "ticket": ticket})

    def test_exact_service_account_permissions_and_private_rotation(self):
        self.execute("setup", "--staging")
        accounts = [c[1] for c in self.changes if c[0] == "service"]
        self.assertEqual(len(accounts), 2)
        self.assertEqual(accounts[0][3:], ("--raw", "--vault", DOMAIN + "-staging:read_items"))
        self.assertEqual(accounts[1][3:], ("--raw", "--vault", DOMAIN + ":read_items",
                                           "--vault", DOMAIN + "-recovery:read_items,write_items"))
        with patch("credentials.rollout.guide") as guide:
            self.execute("rotate", "vault", "--staging")
        self.assertEqual(guide.call_count, 2)
        self.assertEqual(len(self.jobs), 4)
        state = self.state()
        self.execute("setup", "--staging")
        self.assertEqual(state, self.state())

    def test_interrupted_provider_issue_retires_only_confirmed_unused_reservation(self):
        create = cloudflare.Cloudflare.issue

        def interrupt(client, slot, name):
            create(client, slot, name)
            raise local.Stop("Lost provider reply")

        with patch.object(cloudflare.Cloudflare, "issue", new=interrupt), self.assertRaises(local.Stop):
            self.execute("setup")
        orphan, = self.tokens
        with patch.object(issuance, "authorize", side_effect=local.Stop("Declined")), self.assertRaises(local.Stop):
            self.execute("setup")
        self.assertIn(orphan, self.tokens)
        self.execute("setup")
        self.assertEqual(len(self.tokens), 4)
        self.assertEqual([c for c in self.changes if c[0] == "revoke"], [("revoke", orphan)])

    def test_enrollment_in_progress_stops_rotation_before_provider_or_vault_writes(self):
        self.execute("setup")
        self.repo_vars["LAB_ENABLED"] = "true"
        self.online = True
        before = self.state()
        for change in ({"state": "joined"}, {"generation": 2}, {"address": None}):
            with patch.dict(self.fleet["lab"], change), self.assertRaisesRegex(local.Stop, "pending enrollments"):
                self.execute("rotate")
            self.assertEqual(before, self.state())

    def test_verified_item_deletion_cannot_silently_reset_the_consumer(self):
        self.execute("setup")
        items = self.op.items["a"*26]
        del items[next(i for i, item in items.items() if item["title"] == "deploy-token")]
        before = self.state()
        with self.assertRaisesRegex(local.Stop, "Restore the original"):
            self.execute("setup")
        self.assertEqual(before, self.state())

    def test_all_groups_resume_after_lost_deploy_reply_without_a_second_rollout(self):
        self.execute("setup", "--staging")
        self.online = self.lose_deploy = True
        self.repo_vars["LAB_ENABLED"] = "true"
        old = set(self.tokens), set(self.keys)
        before = deepcopy(self.op.items)
        with self.assertRaisesRegex(local.Stop, "Lost dispatch"):
            self.execute("rotate", "all", "--staging")
        self.assertTrue(old[0] <= self.tokens.keys() and old[1] <= self.keys.keys())
        saved = deepcopy(self.op.items)
        jobs = deepcopy(self.jobs)
        with patch("credentials.rollout.guide"):
            self.execute("rotate", "--staging")
        self.assertEqual(jobs, self.jobs)
        self.assertEqual(len([job for job in self.jobs.values() if job["path"].endswith("/deploy.yml")]), 1)
        self.assertEqual(len(self.tokens), 4)
        self.assertEqual(len(self.keys), 4)
        self.assertFalse(set(self.tokens) & old[0])
        self.assertEqual(len(set(self.keys) & old[1]), 2)  # stable OIDC registrations
        for vid, items in self.op.items.items():
            for key, item in items.items():
                if item["title"] == vault.METADATA:
                    continue
                self.assertEqual(item, saved[vid][key])
                self.assertEqual(item == before[vid][key], item["title"] == "recovery")
        after = self.state()
        self.execute("setup", "--staging")
        self.assertEqual(after, self.state())

    def test_completed_read_check_does_not_authorize_retirement_after_a_failed_rollout(self):
        self.execute("setup")
        self.repo_vars["LAB_ENABLED"] = "true"
        self.online = self.fail_deploy = True
        old = set(self.tokens)
        with self.assertRaises(github.Failed):
            self.execute("rotate", "cloudflare")
        self.assertTrue(old <= self.tokens.keys())
        self.fail_deploy = False
        self.execute("rotate")
        self.assertFalse(old & self.tokens.keys())
        self.assertEqual(len(self.tokens), 4)
        self.assertEqual(len(self.jobs), 4)

    def test_missing_or_reused_drive_consent_does_not_replace_the_old_grant(self):
        self.execute("setup")
        original = self.op("item", "get", "vm-backup", "--vault", "a"*26)
        with patch.object(drive, "authorize", return_value=vault.read_field(original, drive.FIELD)):
            with self.assertRaisesRegex(local.Stop, "fresh offline grant"):
                self.execute("rotate", "drive")
        self.assertEqual(original, self.op("item", "get", "vm-backup", "--vault", "a"*26))


if __name__ == "__main__":
    unittest.main()
