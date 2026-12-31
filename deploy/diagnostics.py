"""Capture trusted job errors. Separate private detail from the public Actions summary."""
import inspect
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import traceback
from urllib.parse import quote

_hidden = set()
_sensitive = re.compile(r"secret|password|passwd|token|credential|authkey|cookie|authorization|"
                        r"(?:^|_)(?:key|access_key_id|private_key|otp|totp|client_secret|value|previous|access|drive)$", re.I)
_fields = re.compile(r"errors?|error_description|message|msg|description|reason|code|cause|field|details?|"
                     r"status|hint|location|violations|resource|type|title|help|summary|error_chain", re.I)


def protect(value, private=None):
    """Remember secrets in memory, including dynamically issued credentials."""
    if isinstance(value, dict):
        for name, part in value.items():
            protect(part, private is True or bool(_sensitive.search(str(name))) or
                    name in ("RCLONE_DRIVE_CONFIG", "INSTALLER_OTP", "clients", "agent"))
    elif isinstance(value, (list, tuple)):
        for part in value:
            protect(part, private)
    elif private is not False and isinstance(value, str) and len(value) >= 4:
        _hidden.add(value)
        _hidden.update(line for line in value.splitlines() if len(line) >= 8)
        if value.startswith(("{", "[")):
            try:
                protect(json.loads(value))
            except (ValueError, RecursionError):
                pass
    return value


def clean(message):
    protect(dict(os.environ))
    text = message.decode(errors="replace") if isinstance(message, bytes) else str(message)
    # Mask per-run secrets even if a child wrote an Actions masking command.
    for masked in re.findall(r"(?m)^::add-mask::(.+)$", text):
        protect(masked.strip())
    # Match the original credential and one split by terminal formatting.
    # Remove controls before the second pass so a color change can't hide it.
    for normalize in (False, True):
        if normalize:
            text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]", "", text)
        for value in sorted(_hidden, key=len, reverse=True):
            text = text.replace(value, "[redacted]")
            if len(value) < 4096:
                text = text.replace(quote(value, safe="", errors="replace"), "[redacted]")
    text = re.sub(r"-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)", "[redacted]", text)
    text = re.sub(r"(?i)\b(?:install_totp|installer_otp)\b[\"' :=]+[A-Z2-7]{32}\b", "[redacted]", text)
    text = re.sub(r"""(?i)\b(?:tskey-\w+-|github_pat_|gh[pousr]_|ops_|ya29\.|GOCSPX-|eyJ[\w-]*\.|op://|otpauth://)[^\s"',;]+|\$6\$[\w./]+\$[\w./]+""", "[redacted]", text)
    text = re.sub(r"""(?i)(https?://)[^/\s"'<>]+:[^/\s"'<>]+@""", r"\1[redacted]@", text)
    text = re.sub(r"""(?i)(https?://[^\s?"'<>]+)\?[^\s"'<>]+""", r"\1?[redacted]", text)
    text = re.sub(r"""(?i)(\b(?:bearer|basic|PVEAPIToken|PDMAPIToken)\b[ =]+)[^\s"',;]+""", r"\1[redacted]", text)
    text = re.sub(r"""(?i)(["']?\b(?:[\w-]*[_-])?(?:token|secret|password|passwd|otp|key|cookie|authorization|authkey|credential|refresh|apiKey|clientSecret|value)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\n,}]+)""", r"\1[redacted]", text)
    # A default subprocess traceback echoes its entire command, sometimes a script.
    return re.sub(r"(?m)(?:subprocess\.)?(CalledProcessError|TimeoutExpired): Command .*", r"\1: [command omitted]", text)


def provider_message(body):
    if isinstance(body, bytes):
        body = body.decode(errors="replace")
    if isinstance(body, str):
        try:
            body = json.loads(body)
        except ValueError:
            return clean(body)
    if isinstance(body, (dict, list)):
        protect(body)
    parts = []

    def visit(item, label="", depth=0):
        if depth > 20:
            return
        if isinstance(item, dict):
            for key, field in item.items():
                if _fields.fullmatch(key):
                    visit(field, "" if key == "message" else key, depth + 1)
                elif label == "errors" and re.fullmatch(r"[\w.-]{1,60}", key) and not _sensitive.search(key):
                    # Proxmox maps validation failures by parameter name.
                    visit(field, key, depth + 1)
        elif isinstance(item, list):
            for field in item:
                visit(field, label, depth + 1)
        elif isinstance(item, (str, int)):
            parts.append((label + "  " if label else "") + str(item))
    visit(body)
    return clean("\n".join(parts)) or "No message in the error response"


def http_error(operation, response, kind=RuntimeError):
    """str(error) is safe for an existing status-only handler. Private fields are separate."""
    error = kind(f"{operation} returned HTTP {response.status}")
    error.status = response.status
    details = []
    try:
        for header in ("x-homelab-error", "x-request-id", "x-github-request-id", "x-tailscale-request-id", "cf-ray", "retry-after"):
            value = response.getheader(header) if hasattr(response, "getheader") else getattr(response, "headers", {}).get(header)
            if value:
                details.append(header + " " + value)
        details.append(provider_message(response.read()))
    except Exception as problem:
        details.append(f"Error reading response ({type(problem).__name__}) {problem}")
    error.diagnostic = "\n".join(details)
    return error


def location(error):
    frames = traceback.extract_tb(error.__traceback__)
    local = [frame for frame in frames if "lib/python" not in frame.filename.replace("\\", "/").lower()
             and frame.name not in ("require", "check")]
    if not frames:
        return ""
    frame = (local or frames)[-1]
    name = Path(frame.filename).name
    return f" at {name} line {frame.lineno}" if re.fullmatch(r"[\w.-]+\.py", name) else f" at line {frame.lineno}"


def label(error):
    result = type(error).__name__
    if isinstance(error, subprocess.CalledProcessError):
        result += f" exit {error.returncode}"
    if isinstance(error, subprocess.TimeoutExpired):
        result += f" after {error.timeout}s"
    if isinstance(error, OSError) and isinstance(error.errno, int):
        result += f" errno {error.errno}"
    if isinstance(getattr(error, "status", None), int):
        result += f" HTTP {error.status}"
    return result + location(error)


def describe(error):
    """Trace both sides of a failed finally block. Never format argv, stdout, locals or stdin."""
    seen, parts = set(), []
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        heading = getattr(error, "operation", "")
        parts.append((heading + "\n" if heading else "") + label(error))
        for frame in traceback.extract_tb(error.__traceback__):
            parts.append(f"  {Path(frame.filename).name}:{frame.lineno} in {frame.name}")
        if isinstance(error, subprocess.SubprocessError):
            output = getattr(error, "stderr", None)
            if output:
                parts.append(clean(output))
        elif isinstance(error, UnicodeError):
            parts.append(getattr(error, "reason", "Invalid text encoding"))
        else:
            parts.append(str(error))
        if getattr(error, "diagnostic", None):
            parts.append(error.diagnostic)
        error = error.__cause__ or error.__context__
        if error:
            parts.append("Caused by")
    return clean("\n".join(parts))


def _remote_error(kind, value, tb):
    # Runs under python -c, without local repository modules. Avoid printing
    # source lines, request objects or the full command on a subprocess error.
    import subprocess
    import sys
    import traceback

    seen = set()
    while value is not None and id(value) not in seen:
        seen.add(id(value))
        for frame in traceback.extract_tb(value.__traceback__):
            print(f'  File "{frame.filename}", line {frame.lineno}, in {frame.name}', file=sys.stderr)
        if isinstance(value, subprocess.SubprocessError):
            print(type(value).__name__, "exit", getattr(value, "returncode", None),
                  "timeout", getattr(value, "timeout", None), file=sys.stderr)
            details = getattr(value, "stderr", None)
            if details:
                print(details.decode(errors="replace") if isinstance(details, bytes) else details, file=sys.stderr)
        else:
            print(type(value).__name__, str(value), file=sys.stderr)
        if getattr(value, "diagnostic", None):
            print(value.diagnostic, file=sys.stderr)
        value = value.__cause__ or value.__context__
        if value:
            print("Caused by", file=sys.stderr)


def remote(program):
    """Retain the original program's line numbers on the private SSH error pipe."""
    return (inspect.getsource(_remote_error) + "\nimport sys\nsys.excepthook = _remote_error\n"
            f"exec(compile({program!r}, '<string>', 'exec'))\n")


def send(action, message, *, state_only=False):
    """Explicitly enabled on protected main only. No secrets loaded on behalf of a reporter."""
    env = os.environ
    if (env.get("HOMELAB_REPORT_ERRORS") != "true" or env.get("GITHUB_ACTIONS") != "true"
            or env.get("GITHUB_REF") != "refs/heads/main" or env.get("TEST_HOST") or
            env.get("LIVE_TEST") or env.get("TRIAL")):
        return "No private upload for this job."
    body = {"action": action, "message": clean(message), "run": env["GITHUB_RUN_ID"],
            "attempt": env["GITHUB_RUN_ATTEMPT"], "job": env["GITHUB_JOB"], "commit": env["GITHUB_SHA"]}
    if state_only:
        return save_state(body)
    if not env.get("DEPLOY_TOKEN"):
        # A subsequent, separate trusted step can deliver this after early failures.
        path = Path(env["RUNNER_TEMP"], "homelab-error.json")
        with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w", encoding="utf-8") as file:
            json.dump(body, file)
        with open(env["GITHUB_ENV"], "a", encoding="utf-8") as output:
            print("HOMELAB_ERROR_QUEUED=true", file=output)
        return "Queued the private error for the reporting step."
    from enrollment import enrollment
    try:
        result = json.loads(enrollment(env["DOMAIN"], env["DEPLOY_TOKEN"], "/diagnostics", body))
        if not re.fullmatch(r"[a-f0-9-]{36}", str(result.get("id", ""))):
            raise RuntimeError("Invalid diagnostic reference")
    except Exception as problem:
        # Deploy already has the state credentials. Keep an independent copy
        # if the Worker itself is unavailable (including its first publish).
        if not all(env.get(name) for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3")):
            raise
        body["delivery"] = describe(problem)
        return f"Worker delivery failed ({label(problem)}). " + save_state(body)
    receipt = f"Reference {result['id']}. Run homelab logs --lab --run {body['run']}."
    if result.get("truncated"):
        receipt += " Worker history exceeded its per-error limit."
        if all(env.get(name) for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3")):
            receipt += " " + save_state(body)
    return receipt


def save_state(body):
    env = os.environ
    # The Worker reads this from a request header and refuses it in the body.
    if re.fullmatch("[0-9a-f]{12}", env.get("HOMELAB_COMMAND", "")):
        body = {**body, "command": env["HOMELAB_COMMAND"]}
    private = {k: env[k] for k in ("PATH", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_ENDPOINT_URL_S3")}
    private.update(AWS_DEFAULT_REGION="auto", AWS_EC2_METADATA_DISABLED="true")
    key = f"diagnostics/jobs/{body['run']}-{body['attempt']}/{body['job']}-{body['action'].replace(' ', '-')}.json"
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder, "error.json")
        path.write_text(json.dumps(body), encoding="utf-8")
        subprocess.run(["aws", "s3api", "put-object", "--bucket", "homelab-state", "--key", key, "--body", str(path)],
                       env=private, timeout=30, capture_output=True, check=True)
    return (f"Saved private details at homelab-state/{key}. "
            f"Run homelab logs --run {body['run']} --attempt {body['attempt']} --r2.")


def report(action, error, advice):
    # Public output must stay useful even before enrollment exists.
    # Only reserved test domains may show the private reason.
    if os.environ.get("HOMELAB_TEST_DETAILS") == "true" and os.environ.get("DOMAIN", "").endswith(".test"):
        print(describe(error), file=sys.stderr)
    try:
        receipt = send(action, describe(error))
    except Exception as problem:
        receipt = "Private delivery failed (" + label(problem) + ")."
    return f"{action} failed ({label(error)}). {advice} {receipt}"


if __name__ == "__main__":
    try:
        if sys.argv[1:] in (["forward"], ["forward-state"]):
            state_only = sys.argv[1] == "forward-state"
            if not state_only and not os.environ.get("DEPLOY_TOKEN"):
                raise RuntimeError("Missing reporting credential")
            queued = Path(os.environ["RUNNER_TEMP"], "homelab-error.json")
            if queued.exists():
                body = json.loads(queued.read_text(encoding="utf-8"))
                print(send(body["action"], body["message"], state_only=state_only))
                queued.unlink()
        elif sys.argv[1:] == ["credentials"]:
            print(send("Credential check", sys.stdin.read(), state_only=not os.environ.get("DEPLOY_TOKEN")))
        elif sys.argv[1:] == ["shell"]:
            print(send("Deploy hosts", sys.stdin.read()))
        elif sys.argv[1:] == ["redact"]:
            sys.stdout.write(clean(sys.stdin.read()))
        elif sys.argv[1:] == ["http"]:
            print(provider_message(sys.stdin.read()))
        else:
            sys.exit("Expected forward, forward-state, credentials, shell, http or redact.")
    except Exception as problem:
        sys.exit("Could not save private diagnostics (" + label(problem) + ").")
