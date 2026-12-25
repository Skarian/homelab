#!/usr/bin/env bash
qm list
pvesm status
lsblk -o NAME,SIZE,FSTYPE,LABEL,MOUNTPOINTS
free -h
grep -H . /sys/kernel/mm/ksm/{run,pages_sharing}
journalctl -k -b -p warning --no-pager | tail -60
lvs -a -o vg_name,lv_name,lv_size,data_percent,metadata_percent,lv_health_status
cat /proc/pressure/{memory,io}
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
    qm guest cmd "$vmid" network-get-interfaces
    qm guest exec "$vmid" --timeout 90 -- sh -c '
      lscpu; df -h /
      journalctl -k -b -p warning --no-pager | head -45
      journalctl -k -b -p warning --no-pager | tail -18'
    if grep -qx 'name: factory' "$config"; then
      qm guest exec "$vmid" --timeout 90 -- sh -c '
        cd /srv/factory || exit 1
        for dir in /opt/pi-*/bin; do
          sha256sum "$dir/node" "$dir/pi"
          sudo -Hu factory "$dir/node" --version
          sudo -Hu factory "$dir/node" "$dir/pi" --version
          sudo -Hu factory "$dir/node" --jitless "$dir/pi" --version
        done
        journalctl -b --no-pager | grep -Ei "trap|segfault|general protection|core dumped|out of memory" | tail -12'
    fi
    qm guest exec "$vmid" -- sh -c 'free -h; cat /proc/pressure/memory /proc/pressure/io; cloud-init status --long; ip address; systemctl status qemu-guest-agent; tail -80 /var/log/cloud-init-output.log'
  fi
done
