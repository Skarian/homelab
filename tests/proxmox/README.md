# Connected Proxmox test

[`integration.yml`](../../.github/workflows/integration.yml) runs on pull requests
that change deployment code (not documentation). It uses one disposable Proxmox 9.2-1
node from Proxbase v0.4.2 on a standard GitHub runner, Terraform 1.14.0, and bpg
provider 0.91.0. It needs no repository secrets and never reaches the lab.

1. Trust comes from the fixture: Proxbase pins the node's SSH host key during its own
   install and exports the node CA. A different host key is rejected.
2. [`deploy/node.sh`](../../deploy/node.sh) configures host storage and permissions,
   requests a per-run API token, checks the Terraform plan for unapproved deletions,
   prepares requested templates and applies the plan. The sample app (v1 writes a SQLite record
   over HTTP) runs in a legacy guest. The guest's host key comes from the guest agent through the verified
   node, and Ansible uses an expiring per-run key installed the same way.
3. Terraform rejects the API certificate when the CA is untrusted and when the
   endpoint name is not in the certificate.
4. A second deployment must report no host or Terraform changes; app v2 reads the
   same record after its restart.
5. Replace the probe VM and restore its database and file from a test backup.
6. On PRs, rename a Compose VM, reject disk detachment and restore its files
   onto a replacement with a separate `/srv` disk. Remove the alias and restart
   the host. Check guest auto-start, the original replacement SSH key, the
   data mount, both apps' data and the web VM's firewall.
   Proxbase resets DHCP on restart. The test uses the node's `homelab-ip`
   helper to refresh runner SSH and the firewall's HTTP destination.
   The probe check looks up its address on every request.
   Factory pin updates and manual workloads runs cache Qwen before reboot,
   then run Pi once the firewall checks pass. Pin updates also reload the
   base commit's image and repeat both checks behind the firewall. Each
   load must point the Factory tag at the image ID in the verified archive.
   A manual run with `move` instead tests a round trip between independent hosts.
7. Terraform destroys the guests. The test checks that no API token remains.

Failed runs print the guest boot console and Proxmox diagnostics. There are no custom
boot deadlines or step timeouts; GitHub's job limit applies.
