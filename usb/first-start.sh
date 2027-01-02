#!/bin/bash
set -uo pipefail
export DEBIAN_FRONTEND=noninteractive

use_free_updates() {
  sed -i 's|https://enterprise.proxmox.com/debian/|http://download.proxmox.com/debian/|
    /^Components:/s/enterprise/no-subscription/' /etc/apt/sources.list.d/{pve-enterprise,ceph}.sources
}

wait_for_proxmox_update_check() {
  systemctl start pve-daily-update.service || true
}

install_tools() {
  dpkg --configure -a &&
    apt-get update &&
    apt-get install --yes git pipx &&
    pipx install --global --include-deps ansible==15.1.0 &&
    pipx inject --global ansible proxmoxer==2.3.0 requests &&
    curl --fail --silent --show-error --location https://tailscale.com/install.sh | sh
}

create_lab_folder() {
  git init --initial-branch main /srv/lab &&
    git -C /srv/lab config receive.denyCurrentBranch updateInstead
}

join_tailscale() {
  tailscale up --ssh --timeout=60s --auth-key=TAILSCALE_KEY
}

until use_free_updates && wait_for_proxmox_update_check && install_tools &&
  create_lab_folder && join_tailscale; do
  sleep 30
done
rm "$0"
