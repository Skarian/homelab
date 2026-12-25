"""Admission checks use only a plan and synthetic responses from the PVE read API."""

from copy import deepcopy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
from capacity import GiB, MiB, validate


def create(size=20):
    vm = {"node_name": "trial", "cpu": [{"cores": 1, "sockets": 2}],
          "memory": [{"dedicated": 1024}],
          "disk": [{"interface": "scsi0", "size": size, "datastore_id": "pool"}]}
    return {"type": "proxmox_virtual_environment_vm", "mode": "managed",
            "change": {"actions": ["create"], "after": vm}}


class Capacity(unittest.TestCase):
    def setUp(self):
        self.plan = {"variables": {"node_name": {"value": "trial"}}, "resource_changes": [create(26)]}
        self.after = self.plan["resource_changes"][0]["change"]["after"]
        self.thin = dict(lv="guests", vg="homelab", lv_state="a", lv_size=40*GiB,
                         used=2*GiB, metadata_size=100*MiB, metadata_used=3*MiB)
        self.store = dict(storage="pool", active=1, content="images", type="lvmthin",
                          total=40*GiB, avail=38*GiB)
        self.volume = dict(vmid=201, size=10*GiB, volid="pool:vm-201-disk-0", content="images")
        self.guest = dict(vmid=201, name="existing", status="stopped", cpus=2, maxmem=GiB)
        self.api = {
            "storage": [dict(storage="pool", vgname="homelab", thinpool="guests", type="lvmthin")],
            "nodes/trial/status": {"cpuinfo": {"cpus": 4}, "memory": {"total": 4*GiB}},
            "nodes/trial/qemu": [self.guest],
            "nodes/trial/lxc": [],
            "nodes/trial/qemu/201/config": {"scsi0": "pool:vm-201-disk-0,size=10G"},
            "nodes/trial/qemu/201/snapshot": [{"name": "current"}],
            "access/permissions?path=/storage/pool": {"/storage/pool": {"Datastore.Allocate": 1}},
            "nodes/trial/storage": [self.store],
            "nodes/trial/disks/lvmthin": [self.thin],
            "nodes/trial/storage/pool/content": [self.volume],
        }

    def check(self):
        validate(self.plan, lambda path: deepcopy(self.api[path]))

    def test_exact_fit_across_drives_and_one_gib_over(self):
        self.check()
        self.after["disk"][0]["size"] += 1
        with self.assertRaisesRegex(ValueError, f"{GiB} bytes on pool"):
            self.check()

    def test_stopped_unmanaged_and_all_changes_count(self):
        self.plan["resource_changes"].append(create(1))
        with self.assertRaisesRegex(ValueError, f"2 vCPU.*{GiB} bytes of RAM.*{GiB} bytes on pool"):
            self.check()
        self.plan["resource_changes"].pop()
        self.api["nodes/trial/qemu/201/config"]["memory"] = "2048"
        with self.assertRaisesRegex(ValueError, "bytes of RAM"):
            self.check()

    def test_growth_charged_once_and_concurrent_edit_refused(self):
        edit = self.plan["resource_changes"][0]["change"]
        edit["actions"] = ["update"]
        edit["before"] = dict(create(10)["change"]["after"], vm_id=201, name="existing")
        self.after["disk"][0]["size"] = 36
        self.check()
        self.volume["size"] += GiB
        with self.assertRaisesRegex(ValueError, "disk changed since planning"):
            self.check()

    def test_snapshot_or_detached_disk_or_cloud_init_uses_space(self):
        snapshots = self.api["nodes/trial/qemu/201/snapshot"]
        snapshots.append({"name": "yesterday"})
        with self.assertRaisesRegex(ValueError, f"{10 * GiB} bytes"):
            self.check()
        snapshots.pop()
        volumes = self.api["nodes/trial/storage/pool/content"]
        volumes.append(dict(self.volume, vmid=301, volid="pool:vm-301-disk-0"))
        with self.assertRaisesRegex(ValueError, f"{10 * GiB} bytes"):
            self.check()
        volumes.pop()
        self.after["initialization"] = [{"datastore_id": "pool"}]
        with self.assertRaisesRegex(ValueError, f"{4 * MiB} bytes"):
            self.check()

    def test_pressure_and_missing_evidence(self):
        self.thin["metadata_used"] = 90 * MiB
        with self.assertRaisesRegex(ValueError, "metadata"):
            self.check()
        self.thin["metadata_used"] = 4 * MiB
        self.thin["used"] = 11 * GiB
        with self.assertRaisesRegex(ValueError, f"{GiB} bytes on pool"):
            self.check()
        self.api["nodes/trial/disks/lvmthin"].clear()
        with self.assertRaisesRegex(ValueError, "unhealthy"):
            self.check()
        self.store["active"] = 0
        with self.assertRaisesRegex(ValueError, "Inactive"):
            self.check()

    def test_directory_counts_free_space_once(self):
        self.store["type"] = "dir"
        self.store["avail"] = 32 * GiB
        self.volume["used"] = 8 * GiB
        self.check()
        self.store["avail"] -= 1
        with self.assertRaisesRegex(ValueError, "1 bytes on pool"):
            self.check()

    def test_other_host_unknown_size_and_incomplete_plan(self):
        self.after["node_name"] = "other"
        with self.assertRaisesRegex(ValueError, "destination"):
            self.check()
        self.after["node_name"] = "trial"
        self.after["disk"][0]["size"] = None
        with self.assertRaisesRegex(ValueError, "Unknown"):
            self.check()
        self.plan["complete"] = False
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.check()

    def test_no_guest_change_does_not_require_capacity(self):
        for action in ["no-op", "delete"]:
            self.plan["resource_changes"][0]["change"]["actions"] = [action]
            self.api.clear()
            self.check()
        validate({}, None)

    def test_incomplete_storage_rights_or_listing(self):
        acl = self.api["access/permissions?path=/storage/pool"]["/storage/pool"]
        acl.clear()
        with self.assertRaisesRegex(ValueError, "Cannot verify all volumes"):
            self.check()
        acl["Datastore.Allocate"] = 1
        self.api["nodes/trial/storage/pool/content"].clear()
        with self.assertRaisesRegex(ValueError, "Incomplete disk listing"):
            self.check()

    def test_native_defaults_and_clone_inheritance(self):
        self.after.update(cpu=[], memory=[])
        self.check()
        self.after["clone"] = [{"vm_id": 201}]
        self.guest["template"] = 1
        self.api["nodes/trial/qemu/201/config"]["memory"] = "4096"
        with self.assertRaisesRegex(ValueError, "bytes of RAM"):
            self.check()

    def test_disk_growth_does_not_need_spare_cpu(self):
        edit = self.plan["resource_changes"][0]["change"]
        edit["actions"] = ["update"]
        edit["before"] = dict(create(10)["change"]["after"], vm_id=201, name="existing")
        self.guest["cpus"] = 5
        self.check()

    def test_unaccounted_container_creation(self):
        self.plan["resource_changes"][0]["type"] = "proxmox_virtual_environment_container"
        with self.assertRaisesRegex(ValueError, "Cannot verify space"):
            self.check()


if __name__ == "__main__":
    unittest.main()
