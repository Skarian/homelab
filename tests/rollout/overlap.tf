# Added to each host's file only for the final host-scoped push. Both
# applies must reach their provisioner while still holding their own lock.
resource "terraform_data" "overlap" {
  depends_on = [proxmox_virtual_environment_vm.delphi]

  provisioner "local-exec" {
    command = <<-SH
      set -eu
      touch "$round/applying-$HOMELAB_NODE"
      timeout 180 sh -c 'until test -f "$round/applying-pve1" && test -f "$round/applying-spare1"; do sleep 1; done'
    SH
  }
}
