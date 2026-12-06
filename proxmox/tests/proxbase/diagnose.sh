#!/usr/bin/env bash
# This node contains only disposable test workloads and SSH public keys.
qm list
df -h
pvesh get /nodes/pve1/tasks --output-format json |
  python3 -c 'import json,sys; [print(t["upid"]) for t in json.load(sys.stdin) if t.get("id") == "100"]' |
  while read -r task; do
    pvenode task log "$task" | tail -10
  done
for config in /etc/pve/qemu-server/*.conf; do
  vmid=$(basename "$config" .conf)
  if ! grep -q '^template: 1' "$config"; then
    qm config "$vmid"
    pvesh get "/nodes/pve1/qemu/$vmid/status/current" --output-format json |
      python3 -c 'import json,sys; s=json.load(sys.stdin); print({k:s.get(k) for k in ("vmid","name","status","qmpstatus","uptime","mem","maxmem","cpu","diskread","diskwrite")})'
    disk="/var/lib/vz/images/$vmid/vm-$vmid-disk-0.raw"
    if [[ -f "$disk" ]]; then
      loop=$(losetup --find --show --read-only --partscan "$disk")
      lsblk -f "$loop"
      for path in /etc/network/interfaces /etc/network/interfaces.d/50-cloud-init /etc/netplan/50-cloud-init.yaml /etc/systemd/network/10-cloud-init-eth0.network /var/log/cloud-init.log; do
        echo "$path"
        debugfs -R "cat $path" "${loop}p1" 2>&1 | tail -80
      done
      losetup -d "$loop"
    fi
    qm guest cmd "$vmid" network-get-interfaces
    qm guest exec "$vmid" -- sh -c 'cloud-init status --long; ip address; systemctl status qemu-guest-agent; tail -80 /var/log/cloud-init-output.log'
  fi
done
