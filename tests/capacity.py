"""Admission checks use only a plan and synthetic responses from the PVE read API."""

from copy import deepcopy
import io
import json
import os
import re
import subprocess
import tempfile
from contextlib import redirect_stdout
from unittest.mock import patch
import zipfile
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "deploy"))
from capacity import GiB, MiB, admit, validate, verify_growth
from review import assess, main as compare_proposal, pending_enrollment, proposal, read_host
import devices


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

    @patch.dict("os.environ", HOMELAB_SSH_CONFIG="ssh_config", HOMELAB_NODE="trial")
    @patch("capacity.subprocess.run")
    def test_wait_only_if_plan_needs_new_pool_capacity(self, ssh):
        get = lambda path: deepcopy(self.api[path])
        admit(self.plan, get, False)
        self.after["disk"][0]["size"] += 1
        with self.assertRaisesRegex(ValueError, "bytes on pool"):
            admit(self.plan, get, False)
        ssh.assert_not_called()
        self.after["disk"][0]["datastore_id"] = "homelab"

        def finish(*args, **kwargs):
            self.api = json.loads(re.sub(r"\bpool\b", "homelab", json.dumps(self.api)))
        ssh.side_effect = finish
        with self.assertRaisesRegex(ValueError, "bytes on homelab"):
            admit(self.plan, get, False)
        ssh.assert_called_once()
        ssh.reset_mock()
        self.after["disk"][0]["size"] -= 1
        admit(self.plan, get, False)
        ssh.assert_not_called()
        self.api["nodes/trial/storage"] = []
        ssh.side_effect = lambda *a, **k: self.api["nodes/trial/storage"].append(
            dict(self.store, storage="homelab"))
        admit(self.plan, get, False)
        ssh.assert_called_once()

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

    def grow(self):
        edit = self.plan["resource_changes"][0]["change"]
        edit["actions"] = ["update"]
        edit["before"] = dict(create(10)["change"]["after"], vm_id=201, name="existing")
        self.after["disk"][0]["aio"] = "io_uring"

    def test_disk_growth_does_not_need_spare_cpu(self):
        self.grow()
        self.guest["cpus"] = 5
        self.check()

    def test_online_growth_needs_explicit_unchanged_io_mode(self):
        self.grow()
        self.guest["status"] = "running"
        path = "nodes/trial/qemu/201/config"
        self.api[path + "?current=1"] = deepcopy(self.api[path])
        with self.assertRaisesRegex(ValueError, "Stop VM 201"):
            self.check()
        self.api[path]["scsi0"] += ",aio=io_uring"
        with self.assertRaisesRegex(ValueError, "pending changes"):
            self.check()
        self.api[path + "?current=1"] = deepcopy(self.api[path])
        self.check()
        self.after["disk"][0]["aio"] = "native"
        with self.assertRaisesRegex(ValueError, "Stop VM 201"):
            self.check()
        self.after["disk"][0]["size"] = 10
        self.check()

    def test_growth_requires_config_running_disk_and_allocated_volume_to_agree(self):
        verify_growth(self.plan, None)  # a create does not require another API pass
        self.grow()
        path = "nodes/trial/qemu/201/config"
        self.api[path + "?current=1"] = deepcopy(self.api[path])
        self.volume["size"] = 26 * GiB
        with self.assertRaisesRegex(ValueError, "Check VM 201 scsi0"):
            verify_growth(self.plan, self.api.__getitem__)
        self.api[path]["scsi0"] = "pool:vm-201-disk-0,size=26G,aio=io_uring"
        with self.assertRaisesRegex(ValueError, "Check VM 201 scsi0"):
            verify_growth(self.plan, self.api.__getitem__)
        self.api[path + "?current=1"] = deepcopy(self.api[path])
        verify_growth(self.plan, self.api.__getitem__)
        self.volume["size"] -= 1
        with self.assertRaisesRegex(ValueError, "Check VM 201 scsi0"):
            verify_growth(self.plan, self.api.__getitem__)

    def test_unaccounted_container_creation(self):
        self.plan["resource_changes"][0]["type"] = "proxmox_virtual_environment_container"
        with self.assertRaisesRegex(ValueError, "Cannot verify space"):
            self.check()


class Devices(unittest.TestCase):
    def setUp(self):
        self.api = Capacity()
        self.api.setUp()
        self.vm = self.api.after
        self.vm["usb"] = [{"mapping": "board"}]
        self.vm["network_device"] = [{"bridge": "vmbr0"}]
        self.board = {"id": "0403:6001", "path": "1-2", "node": "trial"}
        self.ports = [dict(busnum=1, usbpath=p, vendid="0403", prodid="6001", **{"class": 0}) for p in ("2", "3")]
        self.map = dict(id="board", map=["node=trial,id=0403:6001,path=1-2"], errors=[])
        self.links = ["../../pci0000:00/0000:00:06.0/net/eth0", "../../pci0000:00/0000:00:03.0/block/sda"]
        self.api.api.update({
            "nodes/trial/network": [dict(iface="vmbr0", type="bridge", active=1, bridge_ports="eth0")],
            "nodes/trial/hardware/usb": self.ports,
            "cluster/mapping/usb?check-node=trial": [self.map],
        })

    def check(self):
        def get(path):
            return deepcopy(self.api.api[path])
        get.links = lambda: self.links
        validate(self.api.plan, get)

    def mapping(self, kind, spec):
        self.api.plan["resource_changes"].append({
            "mode": "managed", "type": "proxmox_virtual_environment_hardware_mapping_" + kind,
            "change": {"actions": ["create"], "after": {"name": "board", "map": [spec]}}})

    def test_resolve_identical_units_in_a_new_mapping_and_unplug(self):
        self.api.api["cluster/mapping/usb?check-node=trial"].clear()
        self.mapping("usb", self.board)
        self.check()
        del self.board["path"]
        with self.assertRaisesRegex(ValueError, "ambiguous"):
            self.check()
        self.board["path"] = "1-2"
        self.ports.pop(0)
        with self.assertRaisesRegex(ValueError, "absent"):
            self.check()

    def test_occupied_mapping_and_other_names_for_the_same_port(self):
        self.check()
        other = dict(self.map, id="also-board")
        self.api.api["cluster/mapping/usb?check-node=trial"].append(other)
        config = self.api.api["nodes/trial/qemu/201/config"]
        for device in ("mapping=board,usb3=0", "mapping=also-board", "host=1-2", "1-2", "host=0403:6001"):
            config["usb0"] = device
            with self.assertRaisesRegex(ValueError, "already assigned"):
                self.check()
        del config["usb0"]
        self.api.guest["status"] = "running"
        self.api.api["nodes/trial/qemu/201/config?current=1"] = {"usb0": "mapping=board"}
        with self.assertRaisesRegex(ValueError, "already assigned"):
            self.check()
        self.mapping("usb", dict(self.board, path="1-3"))
        with self.assertRaisesRegex(ValueError, "reassignment"):
            self.check()

    def test_unplugged_device_does_not_block_another_assignment_or_alias(self):
        self.api.api["nodes/trial/qemu/201/config"]["usb0"] = "host=1-7"
        self.check()
        self.api.api["nodes/trial/qemu/201/config"]["usb0"] = "mapping=board"
        self.map["errors"].append({"severity": "error"})
        self.ports.clear()
        self.mapping("usb", self.board)
        change = self.api.plan["resource_changes"][0]["change"]
        change["actions"] = ["update"]
        change["before"] = dict(create(10)["change"]["after"], vm_id=201, name="existing")
        self.vm["name"] = "renamed"
        self.check()

    def test_container_assignment_is_not_claimed_by_a_vm(self):
        self.api.api["nodes/trial/lxc"] = [dict(vmid=501, cpus=1, maxmem=256*MiB)]
        self.api.api["nodes/trial/lxc/501/config"] = {"dev0": "/dev/ttyUSB0"}
        self.api.api["nodes/trial/lxc/501/snapshot"] = []
        with self.assertRaisesRegex(ValueError, "container devices"):
            self.check()

    def test_live_subsystem_id_must_match(self):
        self.vm["usb"] = []
        self.vm["hostpci"] = [{"mapping": "board"}]
        self.api.api["nodes/trial/hardware/pci?pci-class-blacklist="] = [
            dict(id="0000:00:02.0", vendor="0x1af4", device="0x1000", iommugroup=4,
                 subsystem_vendor="0x1af4", subsystem_device="0x0001")]
        self.api.api["cluster/mapping/pci?check-node=trial"] = [
            dict(id="board", map=["node=trial,path=0000:00:02.0,id=1af4:1000,subsystem-id=1af4:0002,iommugroup=4"])]
        with self.assertRaisesRegex(ValueError, "identity"):
            self.check()
        live = self.api.api["cluster/mapping/pci?check-node=trial"][0]
        live["map"] = ["node=trial,path=0000:00:02.0,id=1af4:1000,iommugroup=4"]
        with self.assertRaisesRegex(ValueError, "identity"):
            self.check()
        live["map"][0] += ",subsystem-id=1af4:0001"
        self.check()
        live["checks"] = [{"severity": "error"}]
        with self.assertRaisesRegex(ValueError, "stale"):
            self.check()

    def test_port_must_be_safe_present_and_known(self):
        self.map["errors"].append({"severity": "error"})
        with self.assertRaisesRegex(ValueError, "stale"):
            self.check()
        self.map["errors"].clear()
        self.links.append("../../usb1/1-2/1-2:1.0/block/sdb")
        with self.assertRaisesRegex(ValueError, "storage"):
            self.check()
        self.vm["usb"] = [{"host": "spice"}]
        self.check()
        self.vm["usb"] = [{"host": "0403:6001"}]
        with self.assertRaisesRegex(ValueError, "API token"):
            self.check()
        with self.assertRaisesRegex(ValueError, "plan time"):
            devices.known_selectors({"usb": [{"mapping": True}]})
        self.vm["usb"] = []
        self.vm["network_device"].append({"bridge": "absent"})
        with self.assertRaisesRegex(ValueError, "bridge"):
            self.check()

    def test_pci_isolation_nic_storage_and_relocation(self):
        self.vm["usb"] = []
        self.vm["hostpci"] = [{"device": "hostpci0", "mapping": "board"}]
        slot = dict(id="0000:00:02.0", vendor="0x1af4", device="0x1000", iommugroup=8)
        other = dict(slot, id="0000:00:02.1")
        inventory = self.api.api["nodes/trial/hardware/pci?pci-class-blacklist="] = [slot, other]
        self.api.api["cluster/mapping/pci?check-node=trial"] = []
        spec = dict(id="1af4:1000", path=slot["id"], node="trial", iommu_group=8)
        self.mapping("pci", spec)
        with self.assertRaisesRegex(ValueError, "entire isolated"):
            self.check()
        spec["path"] = "0000:00:02"
        self.check()
        inventory.append(dict(slot, id="0000:00:01.0", **{"class": "0x060400"}))
        self.check()
        inventory.pop()
        inventory.pop()
        for address in ("0000:00:03.0", "0000:00:06.0"):
            spec["path"] = slot["id"] = address
            with self.assertRaisesRegex(ValueError, "storage or networking"):
                self.check()
        slot["iommugroup"] = -1
        with self.assertRaisesRegex(ValueError, "IOMMU"):
            self.check()
        slot["device"] = "0x1001"
        with self.assertRaisesRegex(ValueError, "identity"):
            self.check()


class Review(unittest.TestCase):
    def setUp(self):
        self.host = {"node": "trial", "generation": 1, "resources": [{
            "type": "proxmox_virtual_environment_vm", "address": 'proxmox_virtual_environment_vm.vm["first"]',
            "after": dict(create(26)["change"]["after"], name="first")}]}
        self.state = {"resources": []}
        self.api = Capacity()
        self.api.setUp()

    def artifact(self, extra=False, body=None, **changes):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("proposal.json", body or json.dumps(dict({"head": "abc", "base": "main",
                                                                "hosts": [self.host]}, **changes)))
            if extra:
                z.writestr("../review.py", "unexpected")
        archive.seek(0)
        return archive

    def test_archive_bound_to_both_commits(self):
        self.assertEqual(proposal(self.artifact(), "main", "abc"), [self.host])
        for arg in (dict(extra=True), dict(head="stale"), dict(base="stale"), dict(body=" " * 1048577),
                    dict(hosts=[self.host, self.host]), dict(hosts=[dict(self.host, node="../broken")])):
            with self.assertRaises(ValueError):
                proposal(self.artifact(**arg), "main", "abc")

    def assess(self):
        assess(self.host, self.state, lambda key: deepcopy(self.api.api[key]))

    def test_no_allocations_are_free(self):
        self.assess()
        self.host["resources"][0]["after"]["disk"][0]["size"] = 27
        with self.assertRaisesRegex(ValueError, "1073741824 bytes"):
            self.assess()

    @patch("review.subprocess.check_output")
    def test_initial_vm_only_when_inventory_ledger_and_state_are_all_new(self, aws):
        vm = self.host["resources"][0]["after"]
        vm["disk"][0]["datastore_id"] = "local-lvm"
        vm["clone"] = [{"vm_id": 9001}]
        vm["network_device"] = [{"bridge": "vmbr0"}]
        # A real ledger record always goes through the normal live reader.
        self.assertFalse(pending_enrollment(self.host, {}, {"trial": {"state": "joined"}}))
        with self.assertRaisesRegex(ValueError, "known host"):
            pending_enrollment(self.host, {"trial": {"generation": 1}}, {})
        with self.assertRaisesRegex(ValueError, "known host"):
            pending_enrollment(dict(self.host, generation=2), {}, {})
        aws.assert_not_called()
        for listing in ({"KeyCount": 1, "IsTruncated": False}, {"KeyCount": 0, "IsTruncated": True},
                        {"KeyCount": 0, "IsTruncated": False, "Contents": [{"Key": "old"}]}):
            aws.return_value = json.dumps(listing)
            with self.assertRaisesRegex(ValueError, "Existing host state"):
                pending_enrollment(self.host, {}, {})
        aws.return_value = '{"KeyCount":0,"IsTruncated":false}'
        self.assertTrue(pending_enrollment(self.host, {}, {}))
        self.assertIn("production/trial/", aws.call_args.args[0])

    @patch("review.subprocess.check_output")
    def test_first_vm_requires_a_known_image_and_local_storage_without_passthrough(self, aws):
        vm = self.host["resources"][0]["after"]
        vm["clone"] = [{"vm_id": 9001}]
        with self.assertRaisesRegex(ValueError, "additional drives"):
            pending_enrollment(self.host, {}, {})
        vm["disk"][0]["datastore_id"] = "local-lvm"
        for delta in ({"node_name": "other"}, {"vm_id": 9102}, {"clone": []}, {"clone": [{"vm_id": 500}]},
                      {"usb": [{"host": "1-1"}]}, {"hostpci": [{"id": "0000:01:00.0"}]},
                      {"memory": [{"dedicated": 0}]}, {"network_device": [{"bridge": "vmbr1"}]}):
            with patch.dict(vm, delta), self.assertRaises(ValueError):
                pending_enrollment(self.host, {}, {})
        self.host["resources"].append(deepcopy(self.host["resources"][0]))
        with self.assertRaisesRegex(ValueError, "one ordinary guest"):
            pending_enrollment(self.host, {}, {})
        aws.assert_not_called()

    @patch("review.subprocess.check_output", return_value=b'{"KeyCount":0,"IsTruncated":false}')
    @patch("review.read_host", side_effect=ValueError("Existing host unavailable"))
    def test_deferred_result_does_not_hide_an_existing_failure(self, read, aws):
        vm = self.host["resources"][0]["after"]
        vm["clone"] = [{"vm_id": 9001}]
        vm["disk"][0]["datastore_id"] = "local-lvm"
        with tempfile.TemporaryDirectory() as tmp, patch("review.__file__", str(Path(tmp) / "deploy/review.py")), \
                patch.dict("os.environ", GITHUB_SHA="main", PR_HEAD="abc"):
            (Path(tmp) / "hosts.json").write_text('{"existing":{"generation":1}}')
            records = Path(tmp) / "records"
            records.write_text('{"hosts":{"existing":{"state":"verified"}}}')
            with redirect_stdout(io.StringIO()) as result:
                compare_proposal(self.artifact(), records)
            self.assertEqual(result.getvalue(), "deferred=true\n")
            read.assert_not_called()
            for other, message in (("existing", "unavailable"), ("next", "only one")):
                second = deepcopy(self.host)
                second["node"] = second["resources"][0]["after"]["node_name"] = other
                with redirect_stdout(io.StringIO()) as result, self.assertRaisesRegex(ValueError, message):
                    compare_proposal(self.artifact(hosts=[self.host, second]), records)
                self.assertEqual(result.getvalue(), "")
            read.assert_called_once()

    def test_check_states_the_reason_without_echoing_the_archive(self):
        with tempfile.TemporaryDirectory() as folder:
            archive = Path(folder, "proposal.zip")
            for body, expected in (('{"base":"old","head":"abc","hosts":[]}', "Invalid proposal. Refresh the PR against current main"),
                                   ('{"private', "JSONDecodeError")):
                with zipfile.ZipFile(archive, "w") as out:
                    out.writestr("proposal.json", body)
                run = subprocess.run([sys.executable, "-B", str(Path(__file__).resolve().parents[1] / "deploy/review.py"),
                                      str(archive), "--check"], capture_output=True, text=True,
                                     env={**os.environ, "GITHUB_SHA": "main", "PR_HEAD": "abc"})
                self.assertEqual(run.returncode, 1)
                self.assertIn(expected, run.stderr)
                self.assertNotIn("private", run.stderr)

    def test_only_matched_state_earns_resize_credit(self):
        old = dict(create(10)["change"]["after"], vm_id=201, name="existing")
        self.state["resources"] = [{"type": "proxmox_virtual_environment_vm", "mode": "managed", "name": "vm",
                                    "instances": [{"index_key": "first", "attributes": old}]}]
        new = self.host["resources"][0]["after"]
        new["name"] = "existing"
        new["disk"][0]["size"] = 36
        self.assess()
        new["name"] = "new-alias"
        self.assess()
        new["vm_id"] = 222
        with self.assertRaisesRegex(ValueError, "identity"):
            self.assess()
        del new["vm_id"]
        new["clone"] = [{"vm_id": 9001}]
        with self.assertRaisesRegex(ValueError, "Clone source"):
            self.assess()
        del new["clone"]
        instance = self.state["resources"][0]["instances"][0]
        instance["status"] = "tainted"
        with self.assertRaisesRegex(ValueError, "Unsettled VM"):
            self.assess()
        del instance["status"]
        new["disk"].append(dict(interface="scsi1", size=1, datastore_id="pool"))
        with self.assertRaisesRegex(ValueError, "disk growth"):
            self.assess()
        new["disk"].pop()
        new["disk"][0]["size"] = 9
        with self.assertRaisesRegex(ValueError, "disk growth"):
            self.assess()
        new["disk"][0]["size"] = 36
        self.host["resources"][0]["address"] = "other"
        with self.assertRaisesRegex(ValueError, "capacity"):
            self.assess()

    @patch("review.subprocess.check_output")
    def test_only_verified_generation_on_the_tailnet(self, ssh):
        record = dict(name="trial", generation=1, state="verified", address="100.70.1.2")
        for mismatch in (dict(generation=2), dict(address="127.0.0.1"), dict(name="other"), dict(state="joined")):
            with self.assertRaises(ValueError):
                read_host(self.host, dict(record, **mismatch), None)
        ssh.assert_not_called()

    def test_invalid_store_never_reaches_pvesh(self):
        self.host["resources"][0]["after"]["disk"][0]["datastore_id"] = "foo/../../other"
        with self.assertRaisesRegex(ValueError, "storage ID"):
            self.assess()

    @patch.dict("os.environ", PVE_VM_STORAGE="pool")
    def test_first_clone_reserves_one_template_until_it_exists(self):
        vm = self.host["resources"][0]["after"]
        vm["clone"] = [{"vm_id": 9001}]
        vm["disk"][0]["size"] = 21
        with self.assertRaisesRegex(ValueError, "bytes of RAM"):
            self.assess()
        self.api.api["nodes/trial/status"]["memory"]["total"] = 6 * GiB
        self.assess()
        vm["disk"][0]["size"] = 22
        with self.assertRaisesRegex(ValueError, "4194304 bytes on pool"):
            self.assess()
        self.api.api["nodes/trial/qemu"].append(dict(vmid=9001, template=1))
        self.api.api["nodes/trial/qemu/9001/config"] = {"scsi0": "pool:base-9001"}
        self.api.api["nodes/trial/qemu/9001/snapshot"] = []
        self.api.api["nodes/trial/storage/pool/content"].append(
            dict(volid="pool:base-9001", size=3*GiB, content="images"))
        self.assess()


if __name__ == "__main__":
    unittest.main()
