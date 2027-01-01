"""Offline tests of the protected workflow, host admission and isolation."""
from contextlib import contextmanager
from io import StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch, Mock

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "deploy"), str(ROOT / "backups/vm")]
import restore
import restore_guest as guest
from capacity import GiB, MiB

JOB = {"id": "a" * 32, "source": "first", "destination": "second", "generation": 2,
       "target": 402, "storage": "local", "snapshot": "vm/302/2026-12-23T02:32:41Z", "run": "100", "result": "running"}
ENV = {"GITHUB_EVENT_NAME": "workflow_dispatch", "GITHUB_REF": "refs/heads/main", "GITHUB_ACTOR": "owner",
       "GITHUB_REPOSITORY_OWNER": "owner", "GITHUB_RUN_ATTEMPT": "1", "REQUEST_ID": JOB["id"],
       "GITHUB_RUN_ID": "100", "DEPLOY_TOKEN": "private", "RECOVERY_VAULT_ID": "v" * 26}
WRITER = {"machine": "b" * 32, "generation": 1}
ACCESS = {"server": "backup.example.test", "key": "A" * 120, "token": "private-writer"}
RAW = """# saved configuration
name: delphi
cores: 2
sockets: 2
memory: 2048
scsi0: homelab:vm-302-disk-0,size=20G
ide2: homelab:vm-302-cloudinit,media=cdrom,size=4M
net0: virtio,bridge=vmbr0
net1: e1000,bridge=vmbr1
hostpci0: mapping=graphics
usb0: host=1-3
serial0: socket
serial1: /dev/ttyS0
onboot: 1
#qmdump#map:scsi0:drive-scsi0:homelab:raw:
"""
FILES = [{"filename": k, "crypt-mode": "encrypt", "size": size} for k, size in (
    ("qemu-server.conf.blob", 1024), ("drive-scsi0.img.fidx", 20 * GiB))]
POINT = {"volid": "temporary:backup/" + JOB["snapshot"], "format": "pbs-vm", "vmid": 302, "encrypted": "key"}
COPY = {"name": "restore-402", "tags": "homelab-restore", "digest": "current", "onboot": 0,
        "scsi0": "local:402/disk.raw,size=20G", "serial0": "socket"}
CURRENT = {"guests": {}, "cpus": 4, "memory": 4 * GiB, "stores": {"local": {
    "volumes": [], "total": 30 * GiB, "avail": 30 * GiB, "type": "dir"}}}


class Flow(unittest.TestCase):
    @patch.dict(os.environ, ENV, clear=True)
    @patch("restore.enrollment")
    def test_gate_before_claim(self, worker):
        for key, value in (("GITHUB_RUN_ATTEMPT", "2"), ("GITHUB_ACTOR", "other"),
                           ("GITHUB_REF", "refs/heads/test"), ("REQUEST_ID", "../")):
            with patch.dict(os.environ, {key: value}), self.assertRaises(ValueError):
                restore.execute("lab.test")
        worker.assert_not_called()

    @patch.dict(os.environ, ENV, clear=True)
    @patch("restore.enrollment")
    @patch.object(Path, "read_text", return_value='{"second":{"generation":2}}')
    @patch("restore.read_host")
    @patch("restore.access_for", return_value=ACCESS)
    @patch("restore.deliver")
    def test_private_outcome_and_replacement_refusal(self, send, credentials, host, manifest, worker):
        def run(result):
            worker.side_effect = [json.dumps({"job": JOB, "writer": WRITER}), {"hosts": {"second": {}}}, b'{}']
            send.side_effect = result
            restore.execute("lab.test")
        run(None)
        self.assertEqual(worker.call_args.args[3], {"id": JOB["id"], "run": "100", "result": "isolated"})
        self.assertEqual(send.call_args.args, (host.return_value.ssh, JOB, ACCESS))
        with self.assertRaises(RuntimeError):
            run(RuntimeError("interrupted"))
        self.assertEqual(worker.call_args.args[3]["result"], "unconfirmed")
        with self.assertRaises(restore.Refused) as refused:
            run(restore.Refused("Insufficient capacity. Short by 1 vCPU(s)"))
        self.assertEqual(worker.call_args.args[3]["result"], "refused")
        self.assertIn("Nothing was created", restore.advice(refused.exception))
        self.assertNotIn("1 vCPU", restore.advice(refused.exception))
        self.assertIn("could not reach the backup VM", restore.advice(restore.Refused(
            "pvesm exit 2\nerror fetching datastores - 500 Can't connect to backup.lab.test:443 (Connection timed out)")))
        self.assertIn("unconfirmed", restore.advice(RuntimeError("Connection timed out")))
        manifest.return_value = '{"second":{"generation":3}}'
        with self.assertRaises(ValueError):
            run(None)
        self.assertEqual(credentials.call_count, 3)

    def test_credentials_never_created_or_in_argv(self):
        with patch("restore.recovery.find", return_value=None), patch("restore.recovery.op") as op:
            with self.assertRaises(ValueError):
                restore.access_for("v" * 26, JOB, WRITER, "example.test")
            op.assert_not_called()
        with (patch.dict(os.environ, OP_SERVICE_ACCOUNT_TOKEN="hidden"),
              patch("restore.subprocess.run", return_value=Mock(stdout=b'{"isolated":true,"target":402}')) as run):
            restore.deliver(["ssh", "destination"], JOB, ACCESS)
            argv = " ".join(run.call_args.args[0])
            for secret in (ACCESS["token"], ACCESS["key"], JOB["snapshot"], JOB["id"]):
                self.assertNotIn(secret, argv)
            self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", run.call_args.kwargs["env"])
            self.assertEqual(json.loads(run.call_args.kwargs["input"])["access"], ACCESS)
            run.return_value.stdout = b'{"refused":"Target ID in use"}'
            with self.assertRaisesRegex(restore.Refused, "Target ID in use"):
                restore.deliver(["ssh", "destination"], JOB, ACCESS)
            run.side_effect = subprocess.CalledProcessError(1, "private", stderr=(
                b'  File "/run/secret/restore_guest.py", line 72, in operation\nValueError: secret\n'))
            with patch.object(sys, "stderr", new_callable=StringIO) as error, self.assertRaises(subprocess.CalledProcessError):
                restore.deliver(["ssh", "destination"], JOB, ACCESS)
            self.assertEqual(error.getvalue(), "Restore stopped in restore_guest.py at line 72\n")

    @patch("restore_guest.socket.gethostname", return_value="second.lab.test")
    def test_identical_reserved_and_invalid_ids(self, hostname):
        self.assertEqual(guest.validate(JOB), 302)
        for fields in [{"target": 302}, {"target": 9101}, {"target": 9001}, {"target": "402"},
                       {"destination": "first"}, {"snapshot": "latest"}, {"storage": "local --force"}]:
            with self.assertRaises(ValueError):
                guest.validate({**JOB, **fields})

    @patch("restore_guest.capacity.inventory")
    def test_capacity_checks_use_disk_sizes_including_initialization(self, inventory):
        cfg = guest.parse_config(RAW)
        for changes in ({"cpus": 3}, {"memory": 4 * GiB - 1}, {"guests": {402: {}}},
                        {"stores": {"local": {**CURRENT["stores"]["local"], "avail": 23 * GiB + 4 * MiB - 1}}}):
            inventory.return_value = {**CURRENT, **changes}
            with self.assertRaises(ValueError):
                guest.admit(JOB, cfg, FILES)
        inventory.return_value = CURRENT
        guest.admit(JOB, cfg, FILES)
        with self.assertRaises(RuntimeError):
            guest.admit(JOB, cfg, FILES[:1])
        for option in ["args: -device", "hookscript: local:unsafe", "scsi0: duplicate", "[PENDING]"]:
            with self.assertRaises(ValueError):
                guest.parse_config(RAW + option)

    @patch("restore_guest.socket.gethostname", return_value="second")
    @patch("restore_guest.capacity.inventory", return_value=CURRENT)
    @patch("restore_guest.subprocess.check_output", return_value=json.dumps(FILES))
    @patch("restore_guest.backup.get")
    @patch("restore_guest.command", return_value=RAW.encode())
    def test_no_force_no_boot_strip_all_links_cleanup_on_failure(self, command, get, call, inventory, host):
        closed = []
        @contextmanager
        def registration(*_):
            try:
                yield "temporary", {}, "key"
            finally:
                closed.append(True)

        with patch.object(guest, "temporary_store", registration):
            get.return_value = [{**POINT, "encrypted": "wrong"}]
            with self.assertRaises(ValueError):
                guest.restore(JOB, ACCESS)
            command.assert_not_called()
            self.assertEqual(closed, [True])
            get.return_value = [POINT]
            inventory.return_value = {**CURRENT, "cpus": 3}
            with self.assertRaisesRegex(guest.Refused, "Insufficient capacity. Short by 1 vCPU"):
                guest.restore(JOB, ACCESS)
            self.assertNotIn("create", [c.args[1] for c in command.call_args_list])
            inventory.return_value = CURRENT
            command.reset_mock()
            closed.pop()
            live = {**COPY, "net0": "virtio,link_down=1", "net1": "virtio,link_down=1",
                    "usb0": "host=1-3", "hostpci0": "mapping=graphics", "serial1": "/dev/ttyS0"}
            get.side_effect = [[POINT], live, {"status": "stopped"}, COPY, {"status": "stopped"}]
            self.assertEqual(guest.restore(JOB, ACCESS), {"isolated": True, "target": 402})
            create = command.call_args_list[1].args
            self.assertNotIn("--force", create)
            for key in ("--start", "--onboot"):
                self.assertEqual(create[create.index(key) + 1], "0")
            self.assertEqual(create.count("virtio,link_down=1"), 2)
            self.assertEqual(command.call_args.args[-1], "hostpci0,net0,net1,serial1,usb0")
            self.assertEqual(closed, [True, True])

    def test_registration_removed_even_on_interruption(self):
        import tempfile
        import base64
        with (tempfile.TemporaryDirectory() as tmp, patch.object(guest, "PRIVATE", Path(tmp)),
              patch.object(guest, "TemporaryDirectory", lambda **_: tempfile.TemporaryDirectory(dir=tmp)),
              patch.object(guest.backup, "get", return_value=[]),
              patch.object(guest.backup, "repository", return_value=({}, "fingerprint"))):
            commands = []
            def command(*args):
                commands.append(args)
                if args[:2] == ("pvesm", "remove"):
                    (Path(tmp) / (args[2] + ".pw")).unlink()
                return b'{"fingerprint":"fingerprint"}'
            with patch.object(guest, "command", command), self.assertRaisesRegex(RuntimeError, "interrupt"):
                with guest.temporary_store(JOB, {**ACCESS, "key": base64.b64encode(b"key").decode()}):
                    raise RuntimeError("interrupt")
            self.assertEqual(commands[-1], ("pvesm", "remove", "recover-" + JOB["id"]))
            self.assertFalse(list(Path(tmp).iterdir()))
            self.assertNotIn(ACCESS["token"], repr(commands))

            def unreachable(*args):
                if args[:2] == ("pvesm", "set"):
                    raise subprocess.CalledProcessError(2, args, stderr=b"Can't connect to backup.lab.test:443")
                return command(*args)
            with patch.object(guest, "command", unreachable), self.assertRaisesRegex(guest.Refused, "Can't connect"):
                with guest.temporary_store(JOB, {**ACCESS, "key": base64.b64encode(b"key").decode()}):
                    self.fail("The store was never ready")
            self.assertEqual(commands[-1], ("pvesm", "remove", "recover-" + JOB["id"]))
            self.assertFalse(list(Path(tmp).iterdir()))


if __name__ == "__main__":
    unittest.main()
