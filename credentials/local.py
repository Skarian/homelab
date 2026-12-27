"""Provider I/O for the guided setup. Provider output never goes to the terminal."""

import getpass
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import warnings
import webbrowser


ROOT = Path(__file__).resolve().parents[1]
INSTALL = {
    "op": "Install 1Password CLI 2.41+ and enable desktop integration. Check with op whoami.",
    "gh": "Install GitHub CLI and run gh auth login --web.",
    "cf": "Install Cloudflare CLI with npm install -g cf and run cf auth login.",
    "tailscale": "Install Tailscale, sign in to the intended tailnet and run tailscale status.",
    "rclone": "Install rclone for the initial Drive consent or reauthorization (rclone.org/downloads).",
    "git": "Install Git and run from a clone with a github.com origin.",
    "ssh-keygen": "Install OpenSSH to verify the owner's LAN recovery public key.",
    "openssl": "Install OpenSSL to import the staging TLS certificate.",
    "lego": "Use lego 4 or 5 to obtain the staging certificate, or select an existing PEM pair.",
}


class Stop(Exception):
    """Only literal diagnostics and validated non-secret identifiers are safe to print."""


def check(condition, message):
    if not condition:
        raise Stop(message)


def decoded(value, reason):
    try:
        return json.loads(value)
    except (ValueError, TypeError):
        raise Stop(reason) from None


def executable(tool):
    name = shutil.which(tool)
    if not name and os.name == "nt" and tool == "openssl" and shutil.which("git"):
        bundled = Path(shutil.which("git")).resolve().parents[1] / "usr/bin/openssl.exe"
        if bundled.is_file():
            return [str(bundled)]
    if tool == "cf":
        # npm wrappers on Windows pass arguments through cmd.exe, which can
        # reinterpret JSON. Run the npm package's entry point with Node directly.
        for alias in ("cloudflare", "cf"):
            shim = shutil.which(alias)
            if not shim:
                continue
            if os.name != "nt":
                return [shim]
            entry = Path(shim).parent / "node_modules/cf/bin/cf"
            node = shutil.which("node")
            if entry.is_file() and node:
                return [node, str(entry)]
            if shim.lower().endswith(".exe"):
                return [shim]
        return None
    return [name] if name else None


def run(tool, *args, data=None, env=None, timeout=90, reason=None, cwd=None):
    command = executable(tool)
    check(command, INSTALL[tool])
    # Neither CLI argument strings nor error output are relayed on failure.
    # Ignore ambient CI tokens. Use the owner's provider sessions.
    child = {k: v for k, v in os.environ.items() if not k.upper().startswith(
        ("OP_SERVICE_ACCOUNT", "OP_CONNECT_", "OP_DEBUG", "GH_TOKEN", "GITHUB_TOKEN", "CLOUDFLARE_",
         "CF_", "RCLONE_", "GH_REPO", "GH_HOST", "GH_DEBUG", "NODE_OPTIONS", "LEGO_"))
        and (tool == "op" and not env or not k.upper().startswith("OP_SESSION"))}
    child.update(GH_PROMPT_DISABLED="1", GH_NO_UPDATE_NOTIFIER="1", GH_HOST="github.com",
                 CLOUDFLARE_TELEMETRY_DISABLED="1", WRANGLER_SEND_METRICS="false", NO_COLOR="1")
    if env:
        child.update(env)
    if not isinstance(data, (str, type(None))):
        data = json.dumps(data)
    try:
        result = subprocess.run([*command, *args], env=child, cwd=cwd or ROOT,
                                input=(data or "").encode(), capture_output=True, timeout=timeout,
                                check=True)
        return result.stdout.decode("utf-8-sig").strip()
    except (OSError, UnicodeError, subprocess.SubprocessError):
        raise Stop(reason or INSTALL[tool]) from None


def request(host, path, *, method="GET", bearer=None, data=None, headers=None, accept=(200,), reason):
    """HTTPS only, fixed provider origins, no redirects or response bodies in errors."""
    check(host in ("api.github.com", "api.tailscale.com", "api.cloudflare.com",
                   "www.googleapis.com", "oauth2.googleapis.com", "acme-v02.api.letsencrypt.org"), "Unknown provider.")
    headers = {"User-Agent": "homelab-setup", **(headers or {})}
    if bearer:
        headers["Authorization"] = "Bearer " + bearer
    if data is not None and not isinstance(data, str):
        headers["Content-Type"] = "application/json"
        data = json.dumps(data)
    conn = http.client.HTTPSConnection(host, timeout=30)
    try:
        conn.request(method, path, body=data, headers=headers)
        response = conn.getresponse()
        check(response.status in accept, f"{reason} (HTTP {response.status})")
        raw = response.read()
        if response.status == 404:
            return None
        return decoded(raw, reason) if raw else {}
    except (OSError, ValueError, http.client.HTTPException):
        raise Stop(reason) from None
    finally:
        conn.close()


def prompt(message, *, hidden=False):
    check(sys.stdin.isatty(), "Continue in a private interactive terminal. No secrets are accepted as arguments.")
    # Never let getpass fall back to terminal echo.
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            value = getpass.getpass(message + " ") if hidden else input(message + " ")
        except getpass.GetPassWarning:
            raise Stop("A hidden local prompt is unavailable. Open a private terminal.") from None
    return value.strip()


def authorize(message):
    check(prompt(message + " Type yes to continue.") == "yes", "Stopped. Run the same command to resume.")


def guide(url, message):
    print(f"\n{message}\n  {url}", flush=True)
    if sys.stdin.isatty():
        try:
            webbrowser.open(url)
        except (OSError, webbrowser.Error):
            pass


def file_input(message, pattern=None, *, private=False):
    name = prompt(message).strip("\"'")
    check(name, "No file selected. Rerun to continue.")
    path = Path(name).expanduser()
    check(path.is_file() and not path.is_symlink() and path.stat().st_size < 131072, "Choose a small local file.")
    path = path.resolve()
    if private:
        check(not path.is_relative_to(ROOT), "Move private material outside the checkout before using setup.")
    if pattern:
        check(re.fullmatch(pattern, path.name), "Unexpected file type. Check the selected file.")
    return path


def repository():
    origin = run("git", "remote", "get-url", "origin")
    match = re.fullmatch(r"(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)"
                         r"([A-Za-z0-9-]+/[\w.-]+?)(?:\.git)?/?", origin, re.ASCII)
    check(match and match[1].split("/")[1] not in (".", ".."), INSTALL["git"])
    return match[1]
