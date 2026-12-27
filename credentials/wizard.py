"""Inventory, reconcile, and rotate one owner-operated lab."""

import argparse
import base64
import re
import sys

from . import access, cloudflare, drive, staging, tailnet
from .github import GitHub
from .local import INSTALL, ROOT, Stop, authorize, check, decoded, executable, repository
from .rollout import accounts, complete, dispatch
from .vault import METADATA, Journal, Vault, op


LAB = {
    "cloudflare": ("api-token", "tunnels-token"),
    "terraform": ("access-key-id", "secret-access-key"),
    "tailscale": ("client-id", "client-secret"),
    "dashboards": ("client-id", "client-secret", "dns-token", "owner", "email"),
    "monitoring": ("password", "email"), "installer": ("otp",),
    "github": ("actions-token",), "deploy-token": ("password",),
    "recovery": ("public-key",), "backup": ("rclone-config",), "vm-backup": ("rclone-config",),
}
STAGING = {"backup": ("rclone-config", "password"), "tls": ("chain-base64", "key-base64")}
GROUPS = {"access", "cloudflare", "tailscale", "platform", "github", "vault", "drive", "staging", "certificate"}
BASE = ("git", "op", "gh", "cf", "tailscale", "ssh-keygen")


def arguments(argv):
    parser = argparse.ArgumentParser(prog="lab", description="Set up this lab from a trusted local checkout.")
    commands = parser.add_subparsers(dest="command", required=True)
    for label, message in (("plan", "inspect prerequisites and missing settings without writing"),
                           ("setup", "create missing entries and connect GitHub to 1Password"),
                           ("rotate", "roll out fresh credentials and verify their consumers")):
        cmd = commands.add_parser(label, help=message)
        cmd.add_argument("--staging", action="store_true", help="include the isolated backup staging environment")
        if label == "plan":
            cmd.add_argument("--tools-only", action="store_true", help="find local programs without contacting providers")
        else:
            cmd.add_argument("--dry-run", action="store_true", help="show the proposed changes and exit")
        if label == "rotate":
            cmd.add_argument("groups", nargs="*", metavar="GROUP",
                             help="routine (default), all, or one or more of " + ", ".join(sorted(GROUPS)))
    args = parser.parse_args(argv)
    if args.command == "rotate":
        if not set(args.groups) <= GROUPS | {"all", "routine"} or (
                set(args.groups) & {"all", "routine"} and len(args.groups) > 1):
            parser.error("Use routine, all, or explicit groups. See lab rotate --help.")
        args.staging |= bool(set(args.groups) & {"staging", "certificate"})
    return args


def tools(required, report=False):
    missing = []
    for name in required:
        if not executable(name):
            missing.append(INSTALL[name])
        elif report:
            print(f"  {name} available")
    return missing


def inspect_providers(include_stage):
    # Surface independent failures together, without requesting any new grants.
    errors = []

    def inspect(provider, fn):
        try:
            return fn()
        except Stop as err:
            errors.append(str(err))
        except (AttributeError, IndexError, KeyError, ValueError, TypeError):
            errors.append(f"Unexpected {provider} response. Verify the selected account and CLI version.")

    repo = repository()
    github = inspect("GitHub", lambda: GitHub(repo))
    env = github and inspect("production", lambda: github.inspect("production"))
    stage = github and include_stage and inspect("staging", lambda: github.inspect("staging"))
    vaults = inspect("1Password", lambda: op("vault", "list"))
    domain = (ROOT / "config/domain").read_text(encoding="utf-8").strip()
    check(re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}", domain),
          "Configure config/domain in the checkout.")
    if env:
        check(env.get("LAB_DOMAIN") in ("", domain), "Align config/domain and GitHub LAB_DOMAIN before continuing.")
    cf = inspect("Cloudflare", lambda: cloudflare.Cloudflare(domain, env))
    tenant = inspect("Tailscale", lambda: tailnet.Tailnet(env))
    if errors:
        raise Stop("\n".join(errors))
    return env, stage or None, domain, vaults, cf, tenant


def missing(vault, entries):
    return [title + "/" + key for title, keys in entries.items() for key in keys if not vault.get(title, key)]


class Lab:
    def __init__(self, args):
        env, stage, domain, vaults, cf, tenant = inspect_providers(args.staging)
        self.env, self.stage, self.domain, self.cf, self.tenant = env, stage, domain, cf, tenant
        self.github = env.github
        self.active = self.github.variables.get("LAB_ENABLED") == "true"
        self.vault = Vault(env.get("OP_VAULT") or domain, vaults, {*LAB, METADATA})
        recovery_id = env.get("RECOVERY_VAULT_ID")
        names = [v["name"] for v in vaults if v["id"] == recovery_id]
        check(not recovery_id or len(names) == 1, "The configured recovery vault is inaccessible. Restore access.")
        self.recovery = Vault(names[0] if names else domain + "-recovery", vaults, ())
        self.trial = Vault("homelab-staging", vaults, {*STAGING, METADATA}) if stage else None
        self.vaults = [self.vault, self.recovery] + ([self.trial] if stage else [])
        check(len({v.name.casefold() for v in self.vaults}) == len(self.vaults), "Use distinct vaults.")
        check(all(v.name.casefold() != "homelab-staging" for v in (self.vault, self.recovery)),
              "The staging vault cannot be used for production.")
        check(self.vault.id or not (env.get("OP_VAULT") or "OP_SERVICE_ACCOUNT_TOKEN" in env.secrets),
              "Configured lab vault is missing. Check the selected 1Password account.")
        if stage:
            check(stage.get("LAB_DOMAIN") in ("", domain) and
                  (self.trial.id or "STAGING_VAULT_TOKEN" not in stage.secrets),
                  "Check the staging domain and vault before continuing.")
        self.journal = Journal(self.vault, self.github.repo, domain)
        binding = self.journal.state.get("binding", {})
        for key, expected in self.binding().items():
            check(key not in binding or binding[key] == expected, f"Restore the original {key} for this lab.")
        self.groups = self.selection(args)

    def schemas(self):
        yield self.env, self.vault, LAB
        if self.stage:
            yield self.stage, self.trial, STAGING

    def binding(self):
        result = {"account": self.cf.account, "zone": self.cf.zone, "tailnet": self.tenant.suffix}
        for role, vault in zip(("lab", "recovery", "staging"), self.vaults):
            result[role] = vault.id
        return result

    def selection(self, args):
        pending = self.journal.state.get("rotation")
        if args.command == "plan":
            return set()
        if args.command == "setup":
            check(not pending, "Finish the pending lab rotate before setup.")
            return set()
        selection = set(args.groups)
        if not selection and pending:
            selection = set(pending["groups"])
        if not selection or selection & {"routine", "all"}:
            all_groups = "all" in selection
            selection = {"access", "cloudflare", "tailscale"}
            if self.active:
                selection.add("platform")
            if self.stage:
                selection.add("staging")
            if all_groups:
                selection.update(("drive", "github", "vault"))
                if self.stage:
                    selection.add("certificate")
        check(selection <= GROUPS and ("platform" not in selection or self.active),
              "Platform logins are issued by Deploy after activation. There is no offline platform rotation.")
        check(not pending or (pending["groups"] == sorted(selection) and pending["staging"] == bool(self.stage)),
              "Resume with the same groups and staging selection. See lab plan.")
        return selection

    def plan(self):
        print(f"\n{self.github.repo}  {self.domain}  {self.tenant.suffix}")
        print("  Production deployments", "enabled" if self.active else "disabled")
        gaps = []
        for vault in self.vaults:
            if not vault.id:
                gaps.append(f"Create vault {vault.name}")
        for target, vault, schema in self.schemas():
            absent = missing(vault, schema)
            if absent:
                gaps.append(f"Fill {vault.name}  " + ", ".join(absent))
        if self.cf.missing:
            gaps.append("Create private R2 buckets  " + ", ".join(sorted(self.cf.missing)))
        for target in [self.env] + ([self.stage] if self.stage else []):
            if not target.exists or target.policy_missing:
                gaps.append(f"Configure GitHub {target.name} for main only")
            keys = list(tailnet.FEDERATION[target.name][:2])
            if self.journal.state.get("trust", {}).get(target.name) != [target.get(k) for k in keys]:
                gaps.append(f"Verify Tailscale federation for {target.name} with a temporary admin grant")
            if target is self.env:
                keys.extend(("CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_ZONE_ID", "PLATFORM_TAILNET",
                             "ACME_TERMS", "RECOVERY_VAULT_ID", "OP_VAULT"))
                secrets = ["OP_SERVICE_ACCOUNT_TOKEN"]
            else:
                keys.extend(("STAGING_DRIVE_ACCOUNT", "STAGING_DRIVE_CLIENT_ID", "STAGING_VIP"))
                secrets = ["STAGING_DENIED_FILE", "STAGING_VAULT_TOKEN"]
            for key in keys:
                if not target.get(key):
                    gaps.append(f"Set {target.name} variable {key}")
            for key in secrets:
                if key not in target.secrets:
                    gaps.append(f"Set {target.name} secret {key}")
            if (target is self.env and "OP_SERVICE_ACCOUNT_TOKEN" in target.secrets
                    and not target.get("RECOVERY_VAULT_ID")):
                gaps.append("Replace the current production service account to add recovery vault access")
            if self.journal.state.get("account-" + target.name, {}).get("pending"):
                gaps.append(f"Resume the {target.name} service account handoff")
        if "binding" not in self.journal.state:
            gaps.append("Pin provider identities in the existing lab vault")
        if "rotation" in self.journal.state:
            pending = self.journal.state["rotation"]
            print("  Interrupted rotation. Resume with lab rotate" + (" --staging" if pending["staging"] else ""))
        for gap in gaps:
            print("  " + gap)
        if not gaps:
            print("  Required entries present.")
        if self.groups:
            print("  Rotate " + ", ".join(sorted(self.groups)))
        if "cloudflare" in self.groups or not self.vault.get("cloudflare", "api-token"):
            print("  Wrangler requires account-wide Workers and R2 edit access, including bucket deletion.")
            print("  The separate Terraform token can access only objects in homelab-state.")
        if "cloudflare" in self.groups or not self.vault.get("dashboards", "dns-token"):
            print(f"  DNS editing for dashboard renewal covers the entire {self.domain} zone.")
        if self.groups or gaps:
            print("  Lab access for GitHub is read-only. Recovery login access is read/write.")
            print("  Enablement, enrollment, USB media, backup encryption keys and private SSH keys stay unchanged.")
        return gaps

    def validate(self, gaps):
        for target, vault, schema in self.schemas():
            raw = vault.get(METADATA, "homelab-check")
            previous = self.journal.state.get("checks", {}).get(target.name, {})
            check(raw or not previous.get("passed"), f"Restore the missing {target.name} verification record.")
            if raw:
                proof = decoded(raw, "Invalid credential verification record.")
                check(proof["repo"] == self.github.repo and proof["vault"] == vault.id
                      and proof["environment"] == target.name, "The verification record belongs to another lab.")
                for title, (item_id, _) in proof["items"].items():
                    check(title not in schema or (vault.items.get(title, {}).get("id") == item_id
                          and not missing(vault, {title: schema[title]})),
                          f"Restore the original {target.name} {title} item and fields from 1Password history.")
        if self.groups:
            check(not gaps and "binding" in self.journal.state, "Run lab setup before rotating credentials.")
        if self.active:
            check(self.recovery.id and self.vault.id and not self.cf.missing and self.env.get("RECOVERY_VAULT_ID"),
                  "Production is enabled. Restore the original vault and bucket bindings before setup.")
        if self.groups or self.active:
            check(self.cf.published() == self.active,
                  "Production activation and the published enrollment Worker disagree. Reconcile them before rotating.")
        if (self.active and self.groups - {"staging", "certificate"} and
                not self.journal.state.get("rotation")):
            self.check_enrollment()
        extra = []
        if ("drive" in self.groups or not self.vault.get("backup", drive.FIELD)
                or not self.vault.get("vm-backup", drive.FIELD) or self.trial and not self.trial.get("backup", drive.FIELD)):
            extra.append("rclone")
        if self.trial and ("certificate" in self.groups or missing(self.trial, {"tls": STAGING["tls"]})):
            extra.append("openssl")
        errors = tools(extra)
        check(not errors, "\n".join(errors))
        for slot, (title, fields) in cloudflare.SLOTS.items():
            if "cloudflare" in self.groups or not self.vault.get(title, fields[0]):
                self.cf.policies(slot)
        for title, _, _ in tailnet.SLOTS.values():
            pair = [self.vault.get(title, key) for key in tailnet.CLIENT]
            check(not any(pair) or all(pair), f"Restore the incomplete Tailscale client in {title}.")
            if all(pair) and "tailscale" not in self.groups:
                tailnet.verify_client(*pair)
        key = self.vault.get("recovery", "public-key")
        if key:
            access.verify_key(key)
        seed = self.vault.get("installer", "otp")
        check(not seed or re.fullmatch(access.OTP, seed), "Check the existing installer OTP in 1Password.")
        terms = self.env.get("ACME_TERMS")
        check(not terms or re.fullmatch(access.TERMS, terms), "Check the accepted Let's Encrypt agreement.")
        self.github.check_workflows()

    def check_enrollment(self):
        # Use the same pinned domain and the inventory on main, never a
        # laptop's uncommitted inventory. A retry may already have switched
        # the Worker password, so the serialized job rechecks the live ledger.
        from deploy.enrollment import enrollment
        reason = "Check the deployed Worker and finish pending enrollments before rotating the fleet."
        current = self.github.api("contents/hosts.json?ref=main")
        check(current.get("encoding") == "base64" and current.get("type") == "file", reason)
        desired = decoded(base64.b64decode(current["content"]), reason)
        try:
            hosts = enrollment(self.domain, self.vault.get("deploy-token", "password"), "/hosts")["hosts"]
        except Exception:
            raise Stop(reason) from None
        check(isinstance(desired, dict) and isinstance(hosts, dict) and all(
            name in hosts and hosts[name].get("name") == name and hosts[name].get("address") and
            hosts[name].get("state") == "verified" and hosts[name].get("generation") == entry["generation"]
            for name, entry in desired.items()), reason)

    def setup(self):
        journal, env = self.journal, self.env
        for vault in self.vaults:
            vault.create()
        journal.state.setdefault("binding", {}).update(self.binding())
        journal.save()
        env.prepare()
        if self.stage:
            self.stage.prepare()
        access.owner(self.vault, self.tenant, env)
        access.generate(journal, self.github, {})
        self.cf.apply(journal, env)
        self.tenant.apply(journal, env, self.stage)
        drive.configure(journal, self.trial, self.stage)
        if self.stage:
            staging.configure(self, {})
            self.stage.link_vault(journal, self.trial)
        env.set_variable("OP_VAULT", self.vault.name)
        env.link_vault(journal, self.vault, self.recovery)
        env.set_variable("RECOVERY_VAULT_ID", self.recovery.id)
        check(not missing(self.vault, LAB) and (not self.stage or not missing(self.trial, STAGING)),
              "Check missing entries with lab plan.")
        dispatch(self, None)
        accounts(self)

    def rotate(self):
        groups, journal = self.groups, self.journal
        rotation = journal.begin(groups, bool(self.stage))
        if "access" in groups or "github" in groups:
            access.generate(journal, self.github, rotation)
        if "cloudflare" in groups:
            self.cf.apply(journal, self.env, rotate=True)
        if "tailscale" in groups:
            self.tenant.apply(journal, self.env, self.stage, rotate=True)
        if "drive" in groups:
            drive.configure(journal, self.trial, self.stage, rotation["id"])
        if groups & {"staging", "certificate"}:
            staging.configure(self, rotation)
        if "vault" in groups:
            self.env.link_vault(journal, self.vault, self.recovery, rotate=True)
            if self.stage:
                self.stage.link_vault(journal, self.trial, rotate=True)
        dispatch(self, rotation)
        complete(self, rotation)


def execute(args):
    only = getattr(args, "tools_only", False)
    errors = tools(BASE, only)
    if only:
        print("  Optional tools for new Drive consent and staging certificate import")
        for message in tools(["rclone", "openssl"], report=True):
            print("  " + message)
        print("  " + ("lego available" if executable("lego") else
                      "Staging can import an existing certificate. Install lego only for automatic issuance."))
    check(not errors, "\n".join(errors))
    if only:
        return
    lab = Lab(args)
    gaps = lab.plan()
    lab.validate(gaps)
    if args.command == "plan" or args.dry_run:
        print("  Read-only inspection complete. No account settings changed.")
        return
    try:
        if lab.groups:
            if lab.active and lab.groups - {"staging", "certificate"}:
                print("  Deploy on main will update fleet credentials without applying any workload changes.")
            authorize("Proceed with this rotation and retire the previous managed tokens after verification?")
            lab.rotate()
        else:
            if gaps:
                authorize("Apply these changes and verify access in the protected GitHub environments?")
            lab.setup()
    finally:
        if lab.tenant.token:
            print("Revoke the temporary setup API token at https://login.tailscale.com/admin/settings/keys")
    print("Finished. No activation settings changed.")


def main(argv=None):
    args = arguments(argv)
    try:
        execute(args)
    except Stop as err:
        print(str(err), file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("\nStopped. Run the same command to continue.", file=sys.stderr)
        return 130
    except Exception:
        # A parser exception or provider body may include secrets.
        print("Unexpected response or local file error. Check provider versions and rerun lab plan.", file=sys.stderr)
        return 1
    return 0
