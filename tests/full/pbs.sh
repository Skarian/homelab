#!/usr/bin/env bash
# Run Proxmox Backup Server in a container with a local datastore named homelab.
set -euo pipefail
bin=/usr/lib/x86_64-linux-gnu/proxmox-backup
# Every new container is a new backup server.
[[ -e /srv/homelab ]] || tr -d - < /proc/sys/kernel/random/uuid > /etc/machine-id
mkdir -p /run/sshd
install -d -o backup -g backup -m 0755 /run/proxmox-backup /var/lib/proxmox-backup
install -d -o backup -g backup -m 0750 /dev/shm/pbs
ln -sfn /dev/shm/pbs /run/proxmox-backup/shmem
install -d -o backup -g backup -m 0700 /etc/proxmox-backup
install -o root -g backup -m 0640 /tls.pem /etc/proxmox-backup/proxy.pem
install -o root -g backup -m 0640 /tls.key /etc/proxmox-backup/proxy.key
"$bin/proxmox-backup-api" &
until [[ -s /etc/proxmox-backup/authkey.pub && -s /etc/proxmox-backup/csrf.key ]]; do sleep 1; done
runuser -u backup -- "$bin/proxmox-backup-proxy" &
until curl -ksf -o /dev/null https://127.0.0.1:8007/; do sleep 1; done
proxmox-backup-manager datastore list --output-format json | jq -e 'any(.name == "homelab")' >/dev/null ||
  proxmox-backup-manager datastore create homelab /srv/homelab
touch /run/ready
wait -n
