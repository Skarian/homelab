"""Only the checked-out repository's main-only environments may receive secrets."""

import json
import re
import secrets
import time

from .local import Stop, check, decoded, guide, prompt, request, run
from .vault import service_token


class Failed(Stop):
    """The job completed unsuccessfully. A new attempt may reuse this batch."""


class GitHub:
    def __init__(self, repo):
        self.repo = repo
        self.envs = {}
        self.login = self.api("/user")["login"]
        info = self.api("")
        check(info["full_name"].casefold() == repo.casefold() and info["default_branch"] == "main"
              and info["permissions"]["admin"] and info["owner"]["login"] == self.login,
              "Use your own personal fork with main as its default branch. Clone that fork as origin "
              "and sign in with gh as its owner.")
        self.repo = info["full_name"]
        self.variables = {v["name"]: v["value"] for v in self.list("actions/variables", "variables")}
        self.environments = {e["name"]: e for e in self.list("environments", "environments")}
        shared = self.list("actions/secrets", "secrets")
        check(not any(s["name"] in {"OP_SERVICE_ACCOUNT_TOKEN", "STAGING_VAULT_TOKEN", "STAGING_DENIED_FILE"}
                      for s in shared), "Remove shared lab secrets from GitHub repository scope before proceeding.")

    def api(self, path, method="GET", data=None):
        route = path if path.startswith("/") else f"repos/{self.repo}" + ("/" + path if path else "")
        args = ["api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2026-03-10",
                "--method", method, route]
        if data is not None:
            args += ["--input", "-"]
        raw = run("gh", *args, data=data, reason="GitHub refused the request. Check gh auth status and repository permissions.")
        return decoded(raw, "Unexpected GitHub response.") if raw else {}

    def list(self, path, key):
        size = 30 if key == "variables" else 100
        rows = []
        page = 1
        while True:
            result = self.api(f"{path}?per_page={size}&page={page}")
            rows.extend(result[key])
            if len(rows) == result["total_count"]:
                return rows
            check(len(result[key]) == size and len(rows) < result["total_count"],
                  "Incomplete GitHub listing. Check the repository.")
            page += 1

    def pin_domain(self, domain):
        # A repository variable covers both environments, including a fresh
        # checkout on a runner before the owner commits the local config file.
        if not self.variables.get("LAB_DOMAIN"):
            self.api("actions/variables", "POST", {"name": "LAB_DOMAIN", "value": domain})
            self.variables["LAB_DOMAIN"] = self.api("actions/variables/LAB_DOMAIN")["value"]
        check(self.variables["LAB_DOMAIN"] == domain, "GitHub LAB_DOMAIN changed. Rerun lab plan.")

    def inspect(self, name):
        env = Environment(self, name)
        self.envs[name] = env
        return env

    def check_workflows(self):
        help_text = (f"Check https://github.com/{self.repo}/actions and enable Actions on this fork. "
                     "Require Deploy and Credential check on main.")
        for name in ("deploy", "credentials"):
            try:
                info = self.api(f"actions/workflows/{name}.yml")
            except Stop:
                raise Stop(help_text) from None
            check(info["path"] == f".github/workflows/{name}.yml" and info["state"] == "active",
                  help_text)

    def dispatch(self, inputs, workflow="deploy"):
        payload = {"ref": "main", "inputs": inputs}
        result = self.api(f"actions/workflows/{workflow}.yml/dispatches", "POST", payload)
        run_id = result.get("workflow_run_id")
        check(type(run_id) is int and run_id > 0, "Check Actions before retrying. Dispatch response was lost.")
        return run_id

    def wait(self, run_id, *, check_only=False, workflow="deploy", title=None):
        check(type(run_id) is int and run_id > 0, "Invalid workflow receipt.")
        print(f"  https://github.com/{self.repo}/actions/runs/{run_id}", flush=True)
        while True:
            result = self.api(f"actions/runs/{run_id}")
            check(result["id"] == run_id and result["event"] == "workflow_dispatch"
                  and result["head_branch"] == "main" and result["path"] == f".github/workflows/{workflow}.yml",
                  "Unexpected Actions run. Inspect the deployment before resuming.")
            if result["status"] == "completed":
                break
            time.sleep(10)
        jobs = self.list(f"actions/runs/{run_id}/jobs", "jobs")
        if check_only:
            check(result["conclusion"] == "skipped" and result["display_title"] == "Enrollment dispatch check"
                  and jobs and all(job["conclusion"] == "skipped" for job in jobs),
                  "The dispatch test did not skip every job. Inspect Actions.")
        else:
            check(title and result["display_title"] == title and result["actor"]["login"] == self.login and
                  result["run_attempt"] == 1, "Unexpected verification run. Check Actions before continuing.")
            primary = "verify" if workflow == "credentials" else "deploy"
            if result["conclusion"] != "success" or not any(
                    j["name"].startswith(primary) and j["conclusion"] == "success" for j in jobs):
                raise Failed("The protected workflow did not pass. Correct the failure and resume the same command.")

    def find_dispatch(self, workflow, title):
        recent = self.api(f"actions/workflows/{workflow}.yml/runs?branch=main&event=workflow_dispatch&per_page=100")
        matches = [row["id"] for row in recent["workflow_runs"] if row["display_title"] == title]
        check(len(matches) <= 1, "Duplicate workflow receipts. Review Actions before proceeding.")
        return matches[0] if matches else None

    def dispatch_token(self):
        # The operator's general gh token must never go to the Worker.
        guide("https://github.com/settings/personal-access-tokens/new?name=Homelab+enrollment"
              "&target_name=" + self.login + "&actions=write",
              f"Select Only select repositories, {self.repo} only, and Actions read and write. "
              "Generate the fine-grained token. The wizard will test an inert dispatch on main.")
        token = prompt("Paste the new fine-grained token here (hidden).", hidden=True)
        check(re.fullmatch(r"github_pat_[A-Za-z0-9_]{30,}", token), "Expected a fine-grained GitHub token.")
        result = request("api.github.com", f"/repos/{self.repo}/actions/workflows/deploy.yml/dispatches",
                         method="POST", bearer=token, headers={"X-GitHub-Api-Version": "2026-03-10"},
                         data={"ref": "main", "inputs": {"check_dispatch": "true", "trial": "",
                                                        "reason": "dispatch check"}},
                         reason="Dispatch check failed. Check Actions write permission on just this repo.")
        self.wait(result["workflow_run_id"], check_only=True)
        return token


class Environment:
    def __init__(self, github, name):
        self.github, self.name = github, name
        self.path = "environments/" + name
        self.exists = name in github.environments
        self.variables, self.secrets = {}, {}
        self.policy_missing = False
        if self.exists:
            self.verify(allow_empty=True)
            self.variables = {v["name"]: v["value"] for v in github.list(self.path + "/variables", "variables")}
            self.secrets = {s["name"]: s["updated_at"] for s in github.list(self.path + "/secrets", "secrets")}

    def verify(self, allow_empty=False):
        env = self.github.api(self.path)
        policy = env.get("deployment_branch_policy") or {}
        check(policy.get("custom_branch_policies") is True and policy.get("protected_branches") is False,
              f"Restrict GitHub {self.name} to Selected branches and tags, with only the main branch.")
        rules = self.github.list(self.path + "/deployment-branch-policies", "branch_policies")
        self.policy_missing = not rules
        check((allow_empty and not rules) or (len(rules) == 1 and rules[0]["name"] == "main"
              and rules[0].get("type") == "branch"), f"Require exactly one main branch rule on {self.name}.")

    def prepare(self):
        if not self.exists:
            self.github.api(self.path, "PUT", {"deployment_branch_policy": {
                "protected_branches": False, "custom_branch_policies": True}})
            self.exists = self.policy_missing = True
        if self.policy_missing:
            self.github.api(self.path + "/deployment-branch-policies", "POST", {"name": "main", "type": "branch"})
        self.verify()

    def get(self, key):
        return self.variables.get(key, self.github.variables.get(key, ""))

    def set_variable(self, key, value):
        check(isinstance(value, str) and value and not key.startswith("LAB_ENABLED"), "Unexpected environment setting.")
        if self.get(key) == value:
            return
        path = self.path + "/variables"
        prior = self.variables.get(key)
        method, dest = ("PATCH", path + "/" + key) if prior is not None else ("POST", path)
        self.github.api(dest, method, {"name": key, "value": value})
        check(self.github.api(path + "/" + key)["value"] == value, f"GitHub could not verify {key}.")
        self.variables[key] = value

    def secret(self, name, value):
        self.verify()
        run("gh", "secret", "set", name, "--env", self.name, "--repo", self.github.repo, data=value,
            reason=f"Check permission to write the {self.name} environment secret {name}.")
        receipt = self.github.api(self.path + "/secrets/" + name)
        check(receipt["name"] == name and receipt["updated_at"], "GitHub did not confirm the secret write.")
        self.secrets[name] = receipt["updated_at"]

    def link_vault(self, journal, vault, recovery=None, rotate=False):
        name = "OP_SERVICE_ACCOUNT_TOKEN" if recovery else "STAGING_VAULT_TOKEN"
        key = "account-" + self.name
        current = journal.state.get(key, {})
        target = [vault.id] + ([recovery.id] if recovery else [])
        request_id = journal.state["rotation"]["id"] if rotate else None
        old = current.get("label") or current.get("previous") or ("legacy" if name in self.secrets else "")
        if current.get("pending"):
            check(current["target"] == target, "The pending service account is for a different vault.")
            if self.secrets.get(name) != current.get("before") and name in self.secrets:
                check(current.get("verified"), f"Unexpected new {self.name} service account. Check access before retrying.")
                authorize_handoff(current["pending"])
                journal.state[key] = {"target": target, "label": current["pending"], "updated": self.secrets[name],
                                      "request": request_id, "previous": current.get("previous", "")}
                journal.save()
                return
            guide("https://my.1password.com/developer-tools/infrastructure-secrets",
                  "Check the interrupted service account in 1Password and revoke it if present. "
                  "Its token cannot be retrieved a second time.")
            check(prompt("Type the reserved account name to retry " + current["pending"]) == current["pending"],
                  "Reservation retained.")
        elif name in self.secrets and (not rotate or request_id == current.get("request")):
            if current:
                check(current.get("target") == target and current.get("updated") == self.secrets[name],
                      "Service account changed outside setup. Verify it or use lab rotate vault.")
                return
            if not recovery or self.get("RECOVERY_VAULT_ID") == recovery.id:
                # Preserve an existing environment binding. GitHub cannot reveal its value.
                print(f"  Keeping existing {self.name} service account. Verify access with the protected workflow.")
                return
        label = f"homelab-{self.name}-{secrets.token_hex(4)}"
        journal.state[key] = {"pending": label, "before": self.secrets.get(name), "target": target, "previous": old}
        journal.save()
        token = service_token(label, vault, recovery)
        accessible = decoded(run("op", "vault", "list", "--format=json", env={"OP_SERVICE_ACCOUNT_TOKEN": token,
                             "OP_ACCOUNT": ""}), "Cannot confirm service account access.")
        check(sorted(v["id"] for v in accessible) == sorted(target), "Unexpected service account vault access.")
        journal.state[key]["verified"] = True
        journal.save()
        self.secret(name, token)
        journal.state[key] = {"target": target, "label": label, "updated": self.secrets[name],
                              "request": request_id, "previous": old}
        journal.save()


def authorize_handoff(label):
    check(re.fullmatch(r"homelab-(?:production|staging)-[a-f0-9]{8}", label), "Check the reserved service account.")
    check(prompt("The GitHub secret changed during an interrupted update. Confirm this was your change. "
                 f"Type {label} to test the new link.") == label, "Handoff remains pending.")
