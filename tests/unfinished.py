"""Only a VM with a history that proves it never started may be deleted."""
import copy
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import unfinished

TAINTED = {"node": "first", "known": [101], "tainted": [{"vmid": 101, "name": "web"}], "new": []}
UNKNOWN = {"node": "first", "known": [], "tainted": [], "new": ["web"]}
UPID = "UPID:first:00002B88:00008715:6B365975:qmclone:9001:terraform@pve!run-1798723953-30459:"
NODE = {"variables": {"node_name": {"value": "first"}}}
LOG = [{"n": 1, "t": "create full clone of drive scsi0 (local-lvm:base-9001-disk-0)"},
       {"n": 2, "t": '  Logical volume "vm-101-disk-0" created.'}]


def task(kind, at=10):
    return {"type": kind, "starttime": at}


class Unfinished(unittest.TestCase):
    def clear(self, wanted=UNKNOWN, tasks=(), config=None, status="stopped", rows=({"vmid": 101, "name": "web"},),
              snapshots=("current",), clone=UPID, log=LOG, at=10):
        base = "/nodes/first/qemu"

        def get(path, *args):
            if path == "/nodes/first/tasks":
                return [{**task("qmclone", at), "upid": clone}] if "qmclone" in args else list(tasks)
            return copy.deepcopy({base: list(rows), base + "/101/config": {"name": "web", **(config or {})},
                                  base + "/101/status/current": {"status": status},
                                  base + "/101/snapshot": [{"name": name} for name in snapshots],
                                  f"/nodes/first/tasks/{clone}/log": log}[path])
        with (patch("unfinished.socket.gethostname", return_value="first.lab.test"),
              patch("unfinished.get", side_effect=get), patch("unfinished.subprocess.run") as self.destroy):
            return unfinished.on_host(wanted)

    def test_a_vm_that_never_started_is_deleted(self):
        for arguments in (dict(wanted=TAINTED, tasks=[task("resize"), task("qmconfig")], clone="other"),
                          # Cut before Terraform saw the end of the clone.
                          dict(wanted=TAINTED), dict(), dict(tasks=[task("resize")]),
                          # The start belongs to an older VM with the same ID.
                          dict(tasks=[task("qmstart", 1), task("qmdestroy", 2)])):
            self.assertEqual(self.clear(**arguments), [101])
            self.assertEqual(self.destroy.call_args.args[0], ["qm", "destroy", "101", "--purge", "1"])

    def test_nothing_to_do(self):
        for arguments in (dict(rows=()), dict(rows=(), wanted=TAINTED), dict(rows=({"vmid": 101, "name": "other"},)),
                          dict(wanted={**UNKNOWN, "known": [101]})):
            self.assertEqual(self.clear(**arguments), [])
            self.destroy.assert_not_called()

    def test_any_doubt_keeps_the_vm(self):
        fine = [task("resize")]
        for wanted in (TAINTED, UNKNOWN):
            for arguments in (dict(tasks=[*fine, task("qmstart")]), dict(tasks=[*fine, task("vzdump")]),
                              dict(tasks=[*fine, task("unknown")]), dict(tasks=fine * 1000), dict(status="running"),
                              dict(snapshots=("current", "old")), dict(config={"lock": "backup"}),
                              dict(config={"protection": 1}), dict(config={"name": "other"}),
                              dict(clone=UPID.replace("terraform@pve!run", "root@pam!x")),
                              dict(log=[{"n": 1, "t": 'Logical volume "vm-1010-disk-0" created.'}]),
                              dict(tasks=[task("qmdestroy", 20)])):
                with self.assertRaisesRegex(ValueError, "Check it in Proxmox"):
                    self.clear(wanted, **arguments)
                self.destroy.assert_not_called()
            with self.assertRaisesRegex(ValueError, "still copying VM 101"):
                self.clear(wanted, config={"lock": "clone"})
        # Made by hand with the same name, then set up but never started.
        with self.assertRaisesRegex(ValueError, "already uses the name"):
            self.clear(tasks=fine, clone="other")

    def test_the_plan_selects_tainted_and_new_vms_only(self):
        vm = {"type": unfinished.VM, "mode": "managed",
              "values": {"vm_id": 101, "name": "web", "node_name": "first"}}
        other = {**vm, "values": {**vm["values"], "vm_id": 102}}
        change = lambda name, *actions, kind=unfinished.VM: {
            "type": kind, "mode": "managed", "change": {"actions": list(actions), "after": {"name": name}}}
        plan = {**NODE, "prior_state": {"values": {"root_module": {"resources": [other], "child_modules": [
                    {"resources": [{**vm, "tainted": True}]}]}}},
                "resource_changes": [change("web", "delete", "create"), change("new", "create"),
                                     change("same", "no-op"), change("pool", "create", kind="other")]}
        self.assertEqual(unfinished.request(plan), {**TAINTED, "known": [102, 101], "new": ["new"]})
        self.assertEqual(unfinished.request(NODE), {"node": "first", "known": [], "tainted": [], "new": []})

    def test_plan_again_only_after_a_delete(self):
        with TemporaryDirectory() as directory, patch("unfinished.subprocess.run") as run, \
                patch.dict(os.environ, HOMELAB_NODE="address", HOMELAB_SSH_CONFIG="config"):
            plan, marker = Path(directory, "plan.json"), Path(directory, "cleared")
            plan.write_text(json.dumps(NODE))
            unfinished.main(plan, marker)
            run.assert_not_called()
            plan.write_text(json.dumps({**NODE, "resource_changes": [{"type": unfinished.VM, "mode": "managed", "change": {
                "actions": ["create"], "after": {"name": "web"}}}]}))
            run.return_value = Mock(stdout=b"[]")
            unfinished.main(plan, marker)
            self.assertFalse(marker.exists())
            run.return_value = Mock(stdout=b"[101]")
            unfinished.main(plan, marker)
            self.assertTrue(marker.exists())
            self.assertEqual(json.loads(run.call_args.kwargs["input"]), UNKNOWN)
            # The SSH name of a host can differ from its Proxmox name.
            self.assertEqual(run.call_args.args[0][-2], "address")

    def test_the_program_sent_to_the_host_needs_no_local_modules(self):
        source = Path(unfinished.__file__).read_text(encoding="utf-8")
        program = source.replace("from diagnostics import remote, report\n", "")
        self.assertNotEqual(source, program)
        with patch.object(sys, "argv", ["-c", "--host"]), patch("sys.stdin") as stdin:
            stdin.read.return_value = json.dumps({**UNKNOWN, "node": "elsewhere"})
            with self.assertRaisesRegex(ValueError, "Wrong host"):
                exec(compile(program, "<string>", "exec"), {"__name__": "__main__"})


if __name__ == "__main__":
    unittest.main()
