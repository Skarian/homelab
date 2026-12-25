"""Test a disposable install locally. Never print the login transcript or ticket."""

import errno
import json
import os
import pty
import select
import signal
import subprocess
import sys
import termios
import time


def console(value):
    child, fd = pty.fork()
    if child == 0:
        os.execle("/bin/login", "login", "root", {"LC_ALL": "C", "TERM": "dumb"})

    def expect(marker):
        transcript = b""
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if select.select([fd], [], [], 1)[0]:
                try:
                    block = os.read(fd, 4096)
                except OSError as error:
                    # util-linux login closes the terminal around vhangup() and
                    # reopens it before prompting. A PTY master can see EIO in
                    # this gap. Never retry after submitting a password.
                    if error.errno != errno.EIO or marker != b"Password:" or os.waitid(
                            os.P_PID, child, os.WEXITED | os.WNOHANG | os.WNOWAIT):
                        raise
                    time.sleep(0.02)
                    continue
                if not block:
                    raise RuntimeError("Local login exited before verification")
                transcript = transcript[-4096:] + block
                if marker in transcript:
                    return
        raise RuntimeError("Local login did not reach its expected prompt")

    try:
        expect(b"Password:")
        if termios.tcgetattr(fd)[3] & termios.ECHO:
            raise RuntimeError("Login did not turn off echo")
        os.write(fd, value + b"\n")
        expect(b"# ")
        os.write(fd, b"printf 'local-uid-%s-end\\n' \"$(id -u)\"\n")
        expect(b"local-uid-0-end")
        os.write(fd, b"exit\n")
    finally:
        os.close(fd)
        os.kill(child, signal.SIGHUP)
        os.waitpid(child, 0)


def check(hostname, value):
    sshd = subprocess.check_output(["sshd", "-T", "-C", "user=root,host=localhost,addr=127.0.0.1"],
                                   text=True).splitlines()
    if not {"passwordauthentication no", "kbdinteractiveauthentication no"}.issubset(sshd):
        raise RuntimeError("SSH login policy is incomplete")
    console(value)
    print("PASS: emergency login on a local tty, SSH remains key-only")
    curl = ["curl", "-q", "-fsS", "--max-time", "20", "--noproxy", "*",
            "--cacert", "/etc/pve/pve-root-ca.pem", "--resolve", f"{hostname}:8006:127.0.0.1"]
    url = f"https://{hostname}:8006/api2/json/access"
    subprocess.run(curl + ["--retry", "10", "--retry-connrefused", "--retry-delay", "2", url + "/domains"],
                   check=True, stdout=subprocess.DEVNULL)
    response = subprocess.check_output(curl + ["-d", "username=root@pam", "--data-urlencode",
                                              "password@-", url + "/ticket"], input=value)
    data = json.loads(response)["data"]
    if data["username"] != "root@pam" or not data["ticket"].startswith("PVE:root@pam:"):
        raise RuntimeError("No authenticated emergency session")
    print("PASS: root@pam authenticated over CA-verified local HTTPS")


if __name__ == "__main__":
    check(sys.argv[1], sys.stdin.buffer.read().strip())
