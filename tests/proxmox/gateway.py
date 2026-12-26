"""Run native PBS with a local rclone alias in the disposable backup VM."""

import os
from pathlib import Path

import commission

work = Path.cwd()
hosts, services = commission.connections(work)
backup = services["backup"]
config = "[gdrive]\ntype = alias\nremote = /var/lib/homelab-bridge/objects\n"
os.environ["RCLONE_DRIVE_CONFIG"] = config
fingerprint = (work / "fingerprint").read_text().strip()


def local(script, **data):
    # Substitute only the OAuth configuration check. The bridge, datastore,
    # grants, key creation and host setup all run against the native products.
    assert script == "gateway.py"
    program = (commission.SCRIPTS / script).read_text()
    fixture = f"""
__name__ = 'fixture'
exec({program!r})
def drive_identity(contents):
    if contents.strip() != {config.strip()!r}:
        raise ValueError("The rehearsal can only use its own local directory")
    return {{}}
json.dump(main(json.load(sys.stdin)), sys.stdout)
"""
    return backup.python(fixture, data)


backup.script = local
commission.backups(work, backup, hosts, "lab.test", os.environ["RECOVERY_VAULT_ID"], fingerprint=fingerprint)
