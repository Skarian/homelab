"""Compare public release metadata with reviewed pins. Never execute upstream code."""

from datetime import datetime, timezone
from functools import cache
import gzip
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import diagnostics

MARKER = "<!-- homelab-maintenance-v1 -->"
TITLE = "Lab maintenance and available updates"


def github(path, *args, data=None):
    cmd = ["gh", "api", path, *args]
    if data is not None:
        cmd.extend(["--input", "-"])
    try:
        return json.loads(subprocess.check_output(cmd, input=json.dumps(data).encode() if data else None,
                                                  stderr=subprocess.PIPE, timeout=60))
    except subprocess.CalledProcessError as exc:
        exc.operation = "GitHub " + path.split("?")[0]
        # A failed pagination can have earlier, successful pages on stdout.
        # Only accept a single error object, never echo those pages.
        try:
            error = json.loads(exc.stdout or b"{}")
        except ValueError:
            error = {}
        if isinstance(error, dict) and ("message" in error or "errors" in error):
            exc.diagnostic = diagnostics.provider_message(error)
        raise


def download(url):
    try:
        with urlopen(Request(url, headers={"User-Agent": "homelab-release-review"}), timeout=30) as res:
            return res.read()
    except HTTPError as exc:
        with exc:
            raise diagnostics.http_error("GET " + url, exc, OSError) from exc


def public(url):
    return download(url).decode()


def release(repo, action=False):
    root = f"repos/{repo}/"
    tag = github(root + "releases/latest")["tag_name"]
    if action:
        return github(root + "commits/" + quote(tag, safe=""))["sha"]
    return tag.removeprefix("v")


def newest(index, pattern):
    def version(name):
        return tuple(map(int, re.split(r"[.-]", name)))
    return max(re.findall(pattern, public(index)), key=version)


@cache
def packages_index(suite):
    url = f"https://download.proxmox.com/debian/{suite}/dists/trixie/{suite}-no-subscription/binary-amd64/Packages.gz"
    return gzip.decompress(download(url)).decode()


def proxmox_release(package):
    index = packages_index("pdm" if package.startswith("proxmox-datacenter") else "pbs")
    versions = re.findall(rf"^Package: {re.escape(package)}\n(?:[^\n]+\n)*?Version: ([0-9.-]+)$", index, re.M)
    return max(versions, key=lambda v: tuple(map(int, re.split("[.-]", v))))


def sources():
    folder = Path(os.environ.get("HOMELAB_WORKFLOWS", ".github/workflows"))
    workflows = "\n".join(p.read_text() for p in folder.glob("*.yml"))
    for repo, sha in sorted(set(re.findall(r"\buses:\s*([\w.-]+/[\w.-]+)@([0-9a-f]{40})", workflows))):
        yield repo, sha, lambda repo=repo: release(repo, action=True)
    packages = json.loads(Path("enroll/package.json").read_text())
    for pkg, pin in sorted((packages["dependencies"] | packages["devDependencies"]).items()):
        yield pkg, pin, lambda pkg=pkg: json.loads(public(
            "https://registry.npmjs.org/" + quote(pkg, safe="") + "/latest"))["version"]
    for tool, pattern, source, repo in (
        ("Terraform", r"terraform_version: ([\d.]+)", workflows, "hashicorp/terraform"),
        ("Proxmox provider", r'version\s*=\s*"= ([\d.]+)"', Path("terraform/versions.tf").read_text(),
         "bpg/terraform-provider-proxmox"),
    ):
        pins = sorted(set(re.findall(pattern, source)))
        if not pins:
            raise ValueError(f"Missing {tool} version")
        for pin in pins:
            yield tool, pin, lambda repo=repo: release(repo)
    for pkg, pin in re.findall(r"^([\w.-]+)==([\w.-]+)$", Path("deploy/requirements.txt").read_text(), re.M):
        yield pkg, pin, lambda pkg=pkg: json.loads(public(f"https://pypi.org/pypi/{pkg}/json"))["info"]["version"]
    iso = re.search(r"^version=([\d.-]+)$", Path("installer/build-iso.sh").read_text(), re.M)[1]
    platform = Path("platform/base.yml").read_text()
    agent = re.search(r"pkgs\.tailscale\.com/stable/debian/pool/tailscale_([\d.]+)_amd64\.deb", platform)[1]
    yield "Tailscale", agent, lambda: release("tailscale/tailscale")
    idp = re.search(r'^    version: "([\d.]+)"$', Path("platform/identity.yml").read_text(), re.M)[1]
    yield "tsidp", idp, lambda: release("tailscale/tsidp")
    for package, pin in re.findall(r"^ +- (proxmox-[a-z-]+)=([\d.-]+)$", platform, re.M):
        yield package, pin, lambda package=package: proxmox_release(package)
    yield "PVE installer", iso, lambda: newest("https://enterprise.proxmox.com/iso/",
                                               r"proxmox-ve_(\d+\.\d+-\d+)\.iso")
    for template in sorted(Path("images").glob("*/template.yml")):
        url = re.search(r"^url: (https://\S+)$", template.read_text(), re.M)[1]
        index, build = url.rsplit("/", 2)[:2]
        if index in ("https://cloud.debian.org/images/cloud/bookworm", "https://cloud.debian.org/images/cloud/trixie"):
            version = 13 if index.endswith("/trixie") else 12
            yield f"Debian {version} image", build, lambda index=index: newest(index + "/", r'href="(\d{8}-\d+)/"')
        elif index == "https://cloud-images.ubuntu.com/releases/noble":
            yield "Ubuntu 24.04 image", build.removeprefix("release-"), lambda: newest(
                "https://cloud-images.ubuntu.com/releases/noble/", r'href="release-(\d{8})/"')
        else:
            raise ValueError("Missing image release source for " + template.parent.name)
    docker = Path("tests/backup/Dockerfile")
    if docker.is_file():
        pin = re.search(r"downloads\.rclone\.org/v([\d.]+)/", docker.read_text())[1]
        yield "rclone", pin, lambda: release("rclone/rclone")


def compare(entries, failures=None):
    review, unknown = [], []
    checked = 0
    for name, pin, lookup in entries:
        try:
            latest = lookup()
            if not re.fullmatch(r"[A-Za-z0-9_.+-]{1,80}", latest):
                raise ValueError("Unexpected version")
        except (OSError, ValueError, TypeError, LookupError, EOFError, subprocess.SubprocessError) as error:
            print(f"Could not check {name} ({diagnostics.label(error)})", file=sys.stderr)
            if failures is not None:
                failures.append(f"Check {name}\n" + diagnostics.describe(error))
            unknown.append(name)
            continue
        checked += 1
        if latest != pin:
            review.append(f"- `{name}` from `{pin}` to `{latest}`")
    return checked, review, unknown


def previous(issues):
    matches = [issue for issue in issues if "pull_request" not in issue and
               issue["user"]["login"] == "github-actions[bot]" and
               (issue["body"] or "").startswith(MARKER + "\n")]
    if len(matches) > 1:
        raise ValueError("Multiple maintenance issues")
    return matches[0] if matches else None


def render(result, old, date, fleet):
    checked, changes, unknown = result
    status = {
        "current": "No pending updates were reported by the monitored machines.",
        "pending": "Review available infrastructure updates in private monitoring.",
        "unknown": "Infrastructure update status is incomplete. Check private monitoring.",
    }[fleet]
    last = re.search(r"^Last complete release check (\d{4}-\d{2}-\d{2})$", old, re.M)
    completed = date if not unknown else last[1] if last else "pending"
    lines = [MARKER, f"Last complete release check {completed}", "",
             f"On {date}, checked {checked} public pins. {status}", "",
             "### Changes to review", ""]
    lines += changes or ["No differences found among completed checks."]
    if unknown:
        lines += ["", "### Could not verify", ""] + [f"- `{name}`" for name in unknown]
    advice = ("These versions are part of the Homelab automation. To adopt updates, review a release "
              "from Skarian/homelab and update every Homelab workflow to the same commit in one pull request."
              if os.environ.get("HOMELAB_WORKFLOWS") else "Open focused pull requests when ready.")
    lines += ["", advice + " This review installs nothing.",
              "Keep notes in comments. The next review replaces this description."]
    return "\n".join(lines) + "\n"


def publish(repo, result, date, fleet):
    path = "repos/" + repo + "/issues"
    pages = github(path + "?state=all&creator=github-actions%5Bbot%5D&per_page=100", "--paginate", "--slurp")
    issue = previous(item for page in pages for item in page)
    body = render(result, issue["body"] if issue else "", date, fleet)
    data = {"title": TITLE, "body": body}
    if issue:
        return github(f"{path}/{issue['number']}", "--method", "PATCH", data={**data, "state": "open"})
    return github(path, "--method", "POST", data=data)


def main(publishing):
    date = datetime.now(timezone.utc).date().isoformat()
    fleet = os.environ.get("FLEET", "unknown")
    failures = []
    step = "Read release sources"
    try:
        result = compare(sources(), failures)
        print(render(result, "", date, fleet))
        if publishing:
            step = "Publish the maintenance issue"
            if os.environ.get("GITHUB_REF") != "refs/heads/main" or os.environ.get("GITHUB_EVENT_NAME") not in (
                    "schedule", "workflow_dispatch"):
                sys.exit("Publication requires a scheduled or manual run on main")
            print(publish(os.environ["GITHUB_REPOSITORY"], result, date, fleet)["html_url"])
    except Exception as error:
        print(f"{step} failed ({diagnostics.label(error)})", file=sys.stderr)
        failures.append(step + "\n" + diagnostics.describe(error))
    if failures:
        detail = "\n\n".join(failures)
        if os.environ.get("GITHUB_ACTIONS") != "true":
            print(detail, file=sys.stderr)
        else:
            try:
                print(diagnostics.send("Maintenance review", detail), file=sys.stderr)
            except Exception as error:
                print(f"Private delivery failed ({diagnostics.label(error)})", file=sys.stderr)
        sys.exit(f"{len(failures)} maintenance checks failed")


if __name__ == "__main__":
    main(sys.argv[1:] == ["--publish"])
