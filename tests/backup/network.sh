#!/usr/bin/env bash
# Run only on a fresh nested Proxmox host. Never bridge a guest onto its uplink.
set -euo pipefail
[[ $(hostname -s) == "$1" && $(systemd-detect-virt) =~ ^(qemu|kvm)$ ]]
test ! -e /sys/class/net/vmbr8
cat >> /etc/network/interfaces <<'BRIDGE'

auto vmbr8
iface vmbr8 inet static
    address 192.0.2.1/24
    bridge-ports none
    bridge-stp off
    bridge-fd 0
BRIDGE
ifup vmbr8
test -d /sys/class/net/vmbr8/brif
test -z "$(ls -A /sys/class/net/vmbr8/brif)"
