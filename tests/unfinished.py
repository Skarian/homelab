"""Only a VM with a history that proves it never started may be deleted."""
import copy
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
import unfinished

VM = {"vmid": 101, "name": "web", "node": "first"}


def task(kind, at=10):
    return {"type": kind, "starttime": at}


class Unfinished(unittest.TestCase):
    def run_clear(self, tasks, config=None, status="stopped", rows=({"vmid": 101},), snapshots=("current",)):
        replies = {"/nodes/first/qemu": list(rows), "/nodes/first/qemu/101/config": {"name": "web", **(config or {})},
                   "/nodes/first/qemu/101/status/current": {"status": status},
                   "/nodes/first/qemu/101/snapshot": [{"name": name} for name in snapshots],
                   "/nodes/first/tasks": tasks}
        with (patch("unfinished.socket.gethostname", return_value="first.lab.test"),
              patch("unfinished.get", side_effect=lambda path, *_: copy.deepcopy(replies[path])),
              patch("unfinished.subprocess.run") as self.destroy):
            return unfinished.clear(VM)

    def test_a_vm_that_never_started_is_deleted(self):
        self.assertEqual(self.run_clear([task("resize"), task("qmconfig")]), "cleared")
        self.assertEqual(self.destroy.call_args.args[0], ["qm", "destroy", "101", "--purge", "1"])
        # The start belongs to an older VM with the same ID.
        self.assertEqual(self.run_clear([task("qmstart", 1), task("qmdestroy", 2), task("resize", 3)]), "cleared")
        self.assertEqual(self.run_clear([], rows=()), "missing")
        self.destroy.assert_not_called()

    def test_any_doubt_keeps_the_vm(self):
        fine = [task("resize")]
        for arguments in (dict(tasks=[*fine, task("qmstart")]), dict(tasks=[*fine, task("vzdump")]),
                          dict(tasks=[*fine, task("unknown")]), dict(tasks=[]), dict(tasks=fine * 1000),
                          dict(tasks=[task("resize", 1), task("qmdestroy", 2)]),
                          dict(tasks=fine, status="running"), dict(tasks=fine, snapshots=("current", "old")),
                          dict(tasks=fine, config={"name": "other"}), dict(tasks=fine, config={"lock": "clone"}),
                          dict(tasks=fine, config={"protection": 1})):
            with self.assertRaisesRegex(ValueError, "Check it in Proxmox"):
                self.run_clear(**arguments)
            self.destroy.assert_not_called()

    def test_only_tainted_vms_are_selected(self):
        vm = {"type": "proxmox_virtual_environment_vm", "values": {"vm_id": 101, "name": "web", "node_name": "first"}}
        state = {"values": {"root_module": {"resources": [vm, {**vm, "tainted": True}, {"type": "other", "tainted": True}],
                                            "child_modules": [{"resources": [{**vm, "tainted": True}]}]}}}
        self.assertEqual(unfinished.tainted(state), [VM, VM])
        self.assertEqual(unfinished.tainted({"format_version": "1.0"}), [])

    def test_the_program_sent_to_the_host_needs_no_local_modules(self):
        source = Path(unfinished.__file__).read_text(encoding="utf-8")
        program = source.replace("from diagnostics import remote, report\n", "")
        self.assertNotEqual(source, program)
        with patch.object(sys, "argv", ["-c", "--clear"]), patch("sys.stdin") as stdin:
            stdin.read.return_value = json.dumps({**VM, "node": "elsewhere"})
            with self.assertRaisesRegex(ValueError, "Wrong host"):
                exec(compile(program, "<string>", "exec"), {"__name__": "__main__"})


if __name__ == "__main__":
    unittest.main()
