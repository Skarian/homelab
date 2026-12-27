"""Google One OAuth and separation of production, disposable and staging data."""

import configparser
import json
import re
import tempfile
from pathlib import Path
from urllib.parse import urlencode

from .local import check, decoded, file_input, guide, request, run


SCOPE = "https://www.googleapis.com/auth/drive.file"
FIELD = "rclone-config"
CLIENT = r"([0-9]+)-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com"


def parse(config):
    ini = configparser.ConfigParser(interpolation=None)
    ini.read_string(config)
    check(ini.sections() == ["gdrive"] and not ini.defaults(), "Use one dedicated gdrive remote.")
    drive = dict(ini["gdrive"])
    check(drive.get("type") == "drive" and drive.get("scope") == "drive.file"
          and re.fullmatch(CLIENT, drive.get("client_id", "")) and drive.get("client_secret")
          and not drive.get("team_drive") and not set(drive) - {
              "type", "scope", "client_id", "client_secret", "token", "team_drive"},
          "Expected a dedicated, personal drive.file client. Do not reuse a broad or shared Drive grant.")
    token = decoded(drive["token"], "Invalid rclone OAuth data.")
    check(token.get("refresh_token"), "The Drive client needs offline consent.")
    return drive


def authorize(label, prior):
    if prior:
        client, secret = prior["client_id"], prior["client_secret"]
    else:
        guide("https://console.cloud.google.com/auth/clients",
              f"Google Drive for {label}. Create or select a dedicated Google Cloud project. "
              "Enable Google Drive API, configure an External audience, add only drive.file, and publish "
              "the app to Production. Create a Desktop app client and download its JSON outside Git.")
        data = decoded(file_input("Path to the downloaded Desktop client JSON", r".+\.json", private=True).read_bytes(),
                       "Choose the downloaded Google Desktop client JSON.")
        check("installed" in data, "Use a Desktop client.")
        client, secret = data["installed"]["client_id"], data["installed"]["client_secret"]
        check(re.fullmatch(CLIENT, client) and re.fullmatch(r"[a-zA-Z0-9_.-]{8,}", secret), "Invalid Drive client.")
    print(f"  Authorize {label} in the browser opened by rclone. Use the intended Google One account.", flush=True)
    # No shared rclone configuration, service account or client secret on the command line.
    with tempfile.TemporaryDirectory(prefix="homelab-oauth-") as temp:
        config = Path(temp) / "rclone.conf"
        config.touch(mode=0o600)
        run("rclone", "config", "create", "gdrive", "drive", "scope", "drive.file", "--config", str(config),
            env={"RCLONE_CONFIG_GDRIVE_CLIENT_ID": client, "RCLONE_CONFIG_GDRIVE_CLIENT_SECRET": secret},
            timeout=600, reason="Drive consent failed. Verify your app is published, then retry.")
        ini = configparser.ConfigParser(interpolation=None)
        ini.read(config, encoding="utf-8")
        token = ini["gdrive"]["token"]
    return (f"[gdrive]\ntype = drive\nclient_id = {client}\nclient_secret = {secret}\n"
            f"scope = drive.file\ntoken = {token}\n")


class Drive:
    def __init__(self, config):
        cfg = parse(config)
        self.client = cfg["client_id"]
        self.project = re.fullmatch(CLIENT, self.client)[1]
        self.token = request("oauth2.googleapis.com", "/token", method="POST",
                             headers={"Content-Type": "application/x-www-form-urlencoded"},
                             data=urlencode({"client_id": self.client, "client_secret": cfg["client_secret"],
                                             "grant_type": "refresh_token",
                                             "refresh_token": json.loads(cfg["token"])["refresh_token"]}),
                             reason="Google could not renew access. Reauthorize the original Drive app.")["access_token"]
        info = request("oauth2.googleapis.com", "/tokeninfo", method="POST", bearer=self.token, data="",
                       reason="Cannot verify the Google OAuth grant.")
        check(info["aud"] == self.client and info.get("azp", self.client) == self.client and info["scope"] == SCOPE,
              "Google granted the wrong client or additional scopes. Revoke the unintended grant before retrying.")
        self.owner = self.api("about?fields=user(permissionId)")["user"]["permissionId"]
        check(re.fullmatch(r"[\w-]{5,100}", self.owner), "Missing Drive account identity.")

    def api(self, route, **options):
        return request("www.googleapis.com", "/drive/v3/" + route, bearer=self.token,
                       reason="Cannot confirm Drive ownership or isolation.", **options)

    def sentinel(self, name, create=False):
        check(re.fullmatch(r"homelab-sentinel-[a-z0-9]{26}", name), "Invalid ownership marker.")
        query = f"name = '{name}' and trashed = false and appProperties has {{ key='lab' and value='{name}' }}"
        found = self.api("files?" + urlencode({"q": query, "fields": "nextPageToken,files(id,ownedByMe)"}))
        rows = found["files"]
        check(not found.get("nextPageToken") and len(rows) <= 1, "Resolve duplicate Drive sentinels.")
        if not rows and create:
            self.api("files", method="POST", data={"name": name, "appProperties": {"lab": name}})
            return self.sentinel(name)
        check(rows and rows[0]["ownedByMe"] and re.fullmatch(r"[\w-]{10,200}", rows[0]["id"]),
              "Restore the owner-created production Drive sentinel.")
        return rows[0]["id"]


def connect(label, vault, title, used, operation=None):
    config = vault.get(title, FIELD)
    changed = not config or operation and vault.get(title, "homelab-consent") != operation
    if changed:
        prior = parse(config) if config else None
        config = authorize(label, prior)
        if prior:
            fresh = parse(config)
            check(fresh["client_id"] == prior["client_id"] and
                  json.loads(fresh["token"])["refresh_token"] != json.loads(prior["token"])["refresh_token"],
                  "Drive must return a fresh offline grant for the original application. Retry consent.")
            if "team_drive" in prior:
                config += "team_drive =\n"
    grant = Drive(config)
    check(grant.project not in used, "Use separate Google Cloud projects for each backup client.")
    used.add(grant.project)
    previous = vault.get(title, "homelab-account")
    check(not previous or previous == grant.owner, "Select the original Google Drive account.")
    if changed or not previous:
        fields = {FIELD: config, "homelab-account": grant.owner}
        if operation:
            fields["homelab-consent"] = operation
        vault.put(title, fields)
    return grant


def configure(journal, staging, env, operation=None):
    projects = set()
    production = connect("production VM backups", journal.vault, "vm-backup", projects, operation)
    connect("disposable installer and backup tests", journal.vault, "backup", projects, operation)
    if staging:
        trial = connect("interactive staging", staging, "backup", projects, operation)
        check(env.get("STAGING_DRIVE_CLIENT_ID") in ("", trial.client)
              and env.get("STAGING_DRIVE_ACCOUNT") in ("", trial.owner), "Unexpected staging Drive grant.")
        name = "homelab-sentinel-" + journal.vault.id
        marker = production.sentinel(name, create=not journal.state.get("sentinel"))
        check(production.api("files/" + marker + "?fields=id,trashed") == {"id": marker, "trashed": False}
              and trial.api("files/" + marker + "?fields=id", accept=(200, 404)) is None,
              "Staging can access production data or its isolation is unconfirmed.")
        env.set_variable("STAGING_DRIVE_CLIENT_ID", trial.client)
        env.set_variable("STAGING_DRIVE_ACCOUNT", trial.owner)
        key = "STAGING_DENIED_FILE"
        if not journal.state.get("sentinel") or key not in env.secrets:
            env.secret(key, marker)
            journal.state["sentinel"] = {"id": marker, "updated": env.secrets[key]}
            journal.save()
        check(journal.state["sentinel"] == {"id": marker, "updated": env.secrets[key]},
              "The pinned staging sentinel changed. Check the production file and staging environment.")
