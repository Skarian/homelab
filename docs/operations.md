# Operations

How the implemented pieces are set up and used. Status and evidence live in the
[architecture plan](architecture-plan.md#build-status).

## One-time setup

The `production` environment allows only `main`. Its one secret,
`OP_SERVICE_ACCOUNT_TOKEN`, reads only the `skaria.cloud` vault. The USB, deploy
and restic passwords have been generated and their references verified. The
[disposable live trial](https://github.com/Skarian/homelab/actions/runs/49210793683)
passed through guest deployment, Drive restore and cleanup. The [second trial](https://github.com/Skarian/homelab/actions/runs/49433037461)
also triggered a separate deployment job. Physical deployment remains untested.

To copy the setup, use the item and field names below in your own vault. Set
`OP_VAULT` and `LAB_DOMAIN` if they differ from `skaria.cloud`. Put the listed
non-secret variables in the GitHub environment.

| Service | Vault item and fields | Provider setup and GitHub variables |
| --- | --- | --- |
| Cloudflare | `cloudflare/api-token` | Worker scripts and routes, custom domains, DNS and R2 edit, bucket `homelab-recovery`. Set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`. |
| Terraform | `terraform/access-key-id`, `terraform/secret-access-key` | Create a private R2 bucket named `homelab-state`. Use the S3 credentials of an R2 Object Read & Write token restricted to that bucket. |
| Tailscale | `tailscale/client-id`, `tailscale/client-secret` | OAuth client with device read and key creation for both host tags. Federate `tag:ci` only for this repo's trusted workflow on main. Set `TAILSCALE_FEDERATED_CLIENT_ID`, `TAILSCALE_FEDERATED_AUDIENCE`. |
| Google Drive | `backup/rclone-config` (full config with a `gdrive` remote), `restic-password/password` | Authorize rclone once. Keep a recovery copy of the restic password. |
| Physical lab only | `github/actions-token`, `recovery/public-key`, `usb-token/password`, `deploy-token/password` | Repo-scoped Actions write token, public LAN recovery key and two random passwords. Keep the private key outside automation. |

The [workflow](../.github/workflows/deploy.yml) resolves these references and
publishes Worker secrets through Wrangler. GitHub's vault token stays in the
1Password steps. Public PR checks use disposable credentials.

Merge these into the existing tailnet policy instead of replacing it. Enrolled hosts
get no grant of their own, so a host that joins cannot reach other machines. If the
policy still has the default allow-all rule, it must be narrowed first.

```jsonc
"tagOwners": { "tag:homelab": ["autogroup:admin"], "tag:homelab-test": ["autogroup:admin"], "tag:ci": ["autogroup:admin"] },
"grants": [
  { "src": ["autogroup:member"], "dst": ["tag:homelab"], "ip": ["*"] },
  { "src": ["tag:ci"], "dst": ["tag:homelab", "tag:homelab-test"], "ip": ["22", "8006"] }
],
"ssh": [
  { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:homelab"], "users": ["root"] },
  { "action": "accept", "src": ["tag:ci"], "dst": ["tag:homelab", "tag:homelab-test"], "users": ["root"] }
]
```

## Live test

On `main`, choose **Actions → Deploy → Run workflow** and check **live_test**.
Only live tests run until you set the **repository** variable `LAB_ENABLED=true`
after configuring physical lab credentials. This enables deployments on merges
and dispatches without `live_test`. The test uses the shared provider
credentials and an ephemeral `tag:homelab-test` host. The run ID and attempt identify its Worker and hostname. Each trial gets a new
store, recovery key, USB token and derived deployment token. The first runner
hosts QEMU outside the tailnet. On enrollment the Worker uses the hosting job's
temporary GitHub token to dispatch a second run on main with the trial ID.
Follow the deployment link in the hosting job. The second runner joins Tailscale,
deploys the guest, backs up to Drive and checks the record after replacing it.
The host waits for both a successful run and a verified enrollment record.
This path does not exercise the physical Worker's long-lived dispatch credential.

The test removes its guest and Drive folder on success. Exit cleanup targets its
own DNS record, R2 exports, VM and Worker. After interruption, inspect the run's
`probe-…` Drive folder and `testing/terraform.tfstate` in R2 before retrying. The test
shares provider permissions with production. Only run trusted code here.

### Rehearse a merge

Keep `LAB_ENABLED` off. Prepare a reviewed PR changing the probe version first.
Start a live test with `wait_for_merge` enabled. After the callback run succeeds,
set repository variable `MERGE_TRIAL` to the **hosting** run ID and attempt
(for example `12345-1`). Merge the PR as the next push to main. Clear the variable
after the push run's **deploy job** is in progress, never while queued. Also clear
it if the rehearsal fails. The merged version must return the current VM boot ID
stored by the previous version before backup and replacement.
The host checks the verified commit against the push and cleans up. If abandoning
the rehearsal before merging, cancel the host and check cleanup as above.

For the physical lab, open enrollment once after the initial Worker deployment.
A new or restored store stays closed until you reconcile its records.

```bash
curl -fsS -X POST -H "Authorization: Bearer $(op read op://skaria.cloud/deploy-token/password)" https://enroll.skaria.cloud/open
```

## USB image

```bash
USB_TOKEN="$(op read op://skaria.cloud/usb-token/password)" enroll/build-iso.sh homelab-installer.iso
```

It downloads the pinned Proxmox VE 9.2-1 ISO, verifies its checksum, and embeds the
answer URL and USB token. Write it to a USB stick with any image writer. The image is a
bearer credential. Keep it private. Rotate the USB password in the vault and redeploy to revoke it.

## Onboarding a host

Automatic discovery and smallest-disk selection passed the
[real-image GitHub trial](https://github.com/Skarian/homelab/actions/runs/48691494754)
on `664bada`, including Secure Boot. Live accounts have been tested with virtual hardware only.
Tests use `enroll-test`; real machine names are chosen in Git.

Declare it in [`hosts.json`](../hosts.json) and merge:

```json
{ "worker1": { "generation": 1 } }
```

The sample application's host is declared in
[`terraform/deployment.auto.tfvars.json`](../terraform/deployment.auto.tfvars.json).
Adding another host does not move the application. Removed or superseded enrollment
records are retained for recovery but are not deployment targets.

- Keep enrolled names in Git and add exactly one new name at a time. The next new
  machine booted with the USB claims that name. The installer reports its NIC MACs;
  no service tag, motherboard UUID or disk serial is supplied by the user.
- The Worker recognizes any recorded NIC before considering pending names. An
  existing or retired machine cannot take a new name. Missing or duplicate firmware
  identifiers do not matter; a request matching two different NIC bindings is refused.
- The new USB helper chooses the smallest writable internal disk by total capacity,
  excluding USB/removable drives. Equal sizes use device-name order without prompting.
  This also applies to authorized reinstalls. No per-host disk selector is used.
  Rebuild the USB for this version: older images cannot resolve the disk placeholder.
- Omit `network` for automatic installer networking. The [ISO test](https://github.com/Skarian/homelab/actions/runs/49431011496/job/152155846575)
  found `iface vmbr0 inet static` after DHCP installation. The LAN address can
  conflict with a future lease. Resolve this before leaving a host on the LAN.
- Reinstalling requires `generation` + 1. A generation's answer is served once; a
  failed or interrupted install also needs a new generation. Only the bound machine
  can use that reinstall authorization. Keep inventory keys stable; renaming a key
  declares a new machine, not an automatic rename of an enrolled host.

Boot the USB and choose automated installation. The host installs, reboots from its
disk, registers its SSH host keys and CA, joins Tailscale with a single-use key, and
the Worker starts the deploy workflow. That workflow verifies the host, adds
`<name>.skaria.cloud`, applies the declared configuration, and retires the install
credential. Then `ssh root@<name>` works over Tailscale SSH. Over the LAN, the recovery
key logs in as root.

## Watching progress

Follow **Publish enrollment and deploy** in Actions. The summary shows UTC stages
through DNS, Proxmox, Terraform, guest access, service checks, backup, restore and
cleanup. Use the first failed stage and exit code even if recovery also failed.

The authenticated Worker `/hosts` response shows the last contact, current phase
(register, download, install, connect or confirm) and last failure with its count.
The installer error tail stays private. On the host, see `journalctl -u homelab-enroll`
and `/var/lib/homelab-enroll/installer.err`. Without a network the host cannot report.

Live trials save the first observed error per phase and exit code in private R2
under `homelab-recovery/diagnostics/<run-id>-<attempt>/`. On failure the runner
also tries to save the latest enrollment status, node inventory and guest service
journals there. These files survive trial cleanup. Delete them after diagnosis.
A hard stop can prevent final collection. A fallback job can remove the trial
Worker and marked DNS record from a fresh runner. If the entire workflow stops,
run `bash scripts/cleanup-trial.sh RUN_ID-ATTEMPT` with the same Cloudflare
credentials, account ID, zone ID and DOMAIN. Check Drive and R2 separately.

The proposed private `enroll.skaria.cloud/status` page will show the last confirmed
stage from USB contact through service checks, last-contact time, retry/failure status,
desired and verified commits, and the GitHub deployment link. It will reuse Worker
records behind authenticated read-only access; no progress page exists yet.
While the installer runs, the truthful state is "waiting for first boot". If reports
stop, the page shows the last contact rather than claiming the machine is healthy.

## Recovery

- **Deploy from a laptop:** disable the Deploy workflow, wait for any running job to
  finish, export the variables listed in `scripts/deploy-lab.sh`, join the tailnet,
  run the script, then re-enable the workflow.
- **Enrollment records:** each deployment saves an export to R2 (`enroll/`). Durable
  Objects also keep 30 days of point-in-time recovery. To restore, POST the export to
  `/import`, compare its generations with `hosts.json`, then POST `/open`.
  Records now use `host:<name>` and include discovered `macs`; old serial-keyed trial
  exports must be reconciled before opening enrollment, never treated as an empty lab.
- **All NICs replaced:** explicitly reset that machine's binding in an export/import,
  removing its host record and any nonce mappings to its name before opening enrollment.
  A moved USB Ethernet adapter carries its MAC identity with it; it is not a new identity.
- **Terraform state:** use the pinned Terraform CLI with `AWS_ACCESS_KEY_ID` and
  `AWS_SECRET_ACCESS_KEY` from the Terraform vault item. Set `AWS_ENDPOINT_URL_S3` to
  `https://<account-id>.r2.cloudflarestorage.com`. Run `terraform -chdir=terraform init`
  for `homelab-state/production/terraform.tfstate`. Live tests override the key.
  If a job dies, confirm the writer is gone and inspect outstanding Proxmox tasks
  before running `terraform -chdir=terraform force-unlock <lock-id>`.
  Deployment exports are in `homelab-recovery/terraform/`. Save the current state
  privately with `state pull` before restoring. Compare lineage, serial and actual
  VMs, then use `state push <snapshot>` and inspect the plan before resuming.
  Rewinding the serial requires an intentional `-force`. Restoring state does
  not restore disks or undo completed Proxmox operations.
- **Application data:** restic snapshots, restored automatically into a guest without data.
  The wrong-path case still needs a test. Verify the repository and expected
  snapshot before recovery. The current playbook can initialize an empty repository.
