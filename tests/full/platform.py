"""Commission one enrolled host without the platform VMs, which need 6 GiB more memory.

The host logins, backup grants, keys, storage setup and timers all come from the
real deploy/commission.py. For backups, a container takes the place of the
backup VM and only its Google Drive setup is skipped.
"""
import json
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "deploy"))
import commission
import diagnostics

sys.excepthook = lambda kind, error, trace: print(diagnostics.describe(error), file=sys.stderr)
work = Path(sys.argv[2])
hosts, _ = commission.connections(work)
domain, vault = os.environ["DOMAIN"], os.environ["RECOVERY_VAULT_ID"]
if sys.argv[1] == "power":
    for host, generation in hosts.values():
        commission.pve_access(host, generation, domain, vault)
        print("Issued the management login for", host.name)
if sys.argv[1] == "backup":
    class Container(commission.Machine):
        def __init__(self):
            self.name, self.guest = "backup", False
            self.argv = ["docker", "exec", "-i", "-e", "PYTHONPATH=/usr/local/sbin", "-e", "HOMELAB_CLIENT=10.99.0.1",
                         "full-pbs", "sh", "-c"]

        def script(self, script, **data):
            if data["action"] == "prepare":
                return {"ready": True}
            return super().script(script, **data)

    os.environ["RCLONE_DRIVE_CONFIG"] = ""
    commission.backups(work, Container(), hosts, domain, vault)
