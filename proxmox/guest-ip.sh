#!/bin/bash
# Ask the guest which IPv4 address it uses to reach this host, excluding Docker bridges.
set -euo pipefail
id=$(pvesh get /cluster/resources --type vm --output-format json |
  python3 -c 'import json, sys
vm, = [v for v in json.load(sys.stdin) if v["type"] == "qemu" and
       "guest-" + sys.argv[1] in (v.get("tags") or "").split(";")]
print(vm["vmid"])' "$1")
host=$(ip -4 -br addr show vmbr0 | awk '{print $3}' | cut -d/ -f1)
qm guest exec "$id" -- ip -j -4 route get "$host" |
  python3 -c 'import ipaddress, json, sys
route = json.loads(json.load(sys.stdin)["out-data"])[0]
print(ipaddress.IPv4Address(route["prefsrc"]))'
