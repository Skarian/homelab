#!/bin/bash
# Ask the guest which IPv4 address it uses to reach this host, excluding Docker bridges.
set -euo pipefail
id=$(qm list | awk -v name="$1" '$2 == name {print $1}')
host=$(ip -4 -br addr show vmbr0 | awk '{print $3}' | cut -d/ -f1)
qm guest exec "$id" -- ip -j -4 route get "$host" |
  python3 -c 'import ipaddress, json, sys
route = json.loads(json.load(sys.stdin)["out-data"])[0]
print(ipaddress.IPv4Address(route["prefsrc"]))'
