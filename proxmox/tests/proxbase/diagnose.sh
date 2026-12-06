#!/usr/bin/env bash
# This node contains only disposable test workloads and SSH public keys.
qm list
df -h
pvesh get /nodes/pve1/tasks --output-format json |
  python3 -c 'import json,sys; [print(t["upid"]) for t in json.load(sys.stdin)]' |
  while read -r task; do
    pvenode task log "$task"
  done
for config in /etc/pve/qemu-server/*.conf; do
  vmid=$(basename "$config" .conf)
  qm config "$vmid"
  if ! grep -q '^template: 1' "$config"; then
    pvesh get "/nodes/pve1/qemu/$vmid/status/current" --output-format json
    qm guest cmd "$vmid" network-get-interfaces
    qm guest exec "$vmid" -- sh -c 'cloud-init status --long; ip address; systemctl status qemu-guest-agent; tail -80 /var/log/cloud-init-output.log'
  fi
done
