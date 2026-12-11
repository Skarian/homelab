# Operations

How the implemented pieces are set up and used. Status and evidence live in the
[architecture plan](architecture-plan.md#build-status).

## One-time setup (not yet done)

These deployment integrations are not configured; the live path has not run.
The agreed next version uses one dedicated `skaria.cloud` 1Password vault and one
GitHub environment secret, `OP_SERVICE_ACCOUNT_TOKEN`, scoped read-only to that vault.
The table is the target setup: `deploy.yml` still reads separate GitHub secrets and
must be updated before following this flow. Existing personal accounts can be used.

| Service | Create | Credential source / non-secret configuration |
| --- | --- | --- |
| GitHub / 1Password | Environment `production`, main-only; vault and read-only service account | GitHub secret `OP_SERVICE_ACCOUNT_TOKEN`; configurable vault name, default `skaria.cloud` |
| HCP Terraform | Organization, workspace `homelab` in **Local** execution mode, API token | `op://skaria.cloud/terraform/api-token`; var `TF_CLOUD_ORGANIZATION` |
| Cloudflare | API token: Workers Scripts and Routes edit, DNS edit on `skaria.cloud`, R2 edit; R2 bucket `homelab-recovery` | `op://skaria.cloud/cloudflare/api-token`; vars `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID` |
| Tailscale | Federated identity for this repo with tag `tag:ci`; OAuth client with `auth_keys` (tag `tag:homelab`) and device read for the Worker | `op://skaria.cloud/tailscale/client-id` and `client-secret`; vars `TAILSCALE_FEDERATED_CLIENT_ID`, `TAILSCALE_FEDERATED_AUDIENCE` |
| GitHub token for the Worker | Fine-grained token, this repo, Actions read/write | `op://skaria.cloud/github/actions-token` |
| Deploy token | Random token shared by the runner and Worker | `op://skaria.cloud/enrollment/deploy-token` |
| USB token | Random token for the reusable USB | `op://skaria.cloud/enrollment/usb-token`; deploy its SHA-256 as Worker secret `USB_TOKEN_SHA256` |
| Google Drive | rclone remote named `gdrive` and restic password | `op://skaria.cloud/backup/rclone-config` and `restic-password` |
| Recovery SSH key | Key pair kept offline or outside the automation-readable vault | `op://skaria.cloud/recovery/public-key`; private key stays outside runner access |

The trusted job will load these references through the official 1Password action
and synchronize only the Worker's required secrets with Wrangler. Machines and the
Worker receive no 1Password service-account token. The same vault feeds local trusted
tests through the CLI. Initial provider accounts, token creation and vault population
are one-time work; copying the repo still needs those accounts and domain settings.

The real-account acceptance test will use separate Worker/store, USB token, names,
Terraform workspace and backup paths. Real credentials do not authorize tests to
claim the real lab's pending name or overwrite its state. Public PR checks remain
credential-free. See [the credential plan](architecture-plan.md#credentials-fixture-proven-vault-integration-planned).

Merge these into the existing tailnet policy instead of replacing it. Enrolled hosts
get no grant of their own, so a host that joins cannot reach other machines. If the
policy still has the default allow-all rule, it must be narrowed first.

```jsonc
"tagOwners": { "tag:homelab": ["autogroup:admin"], "tag:ci": ["autogroup:admin"] },
"grants": [
  { "src": ["autogroup:member"], "dst": ["tag:homelab"], "ip": ["*"] },
  { "src": ["tag:ci"], "dst": ["tag:homelab"], "ip": ["22", "8006"] }
],
"ssh": [
  { "action": "accept", "src": ["autogroup:member", "tag:ci"], "dst": ["tag:homelab"], "users": ["root"] }
]
```

After the first Worker deploy, run `curl -X POST -H "Authorization: Bearer $DEPLOY_TOKEN"
https://enroll.skaria.cloud/open` once. A new or restored store refuses installs until then.

## USB image

```bash
USB_TOKEN=... enroll/build-iso.sh homelab-installer.iso   # needs Docker
```

It downloads the pinned Proxmox VE 9.2-1 ISO, verifies its checksum, and embeds the
answer URL and USB token. Write it to a USB stick with any image writer. The image is a
bearer credential: keep it private, and revoke it by changing `USB_TOKEN_SHA256`.

## Onboarding a host

Automatic discovery and smallest-disk selection passed the
[real-image GitHub trial](https://github.com/Skarian/homelab/actions/runs/48691494754)
on `664bada`, including Secure Boot. Physical hardware and live accounts remain untested.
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
- `network` is optional (`cidr`, `gateway`, `dns`, `mac`); otherwise DHCP. Use a DHCP
  reservation or a static address outside the pool.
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

## Watching progress (planned)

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
- **Terraform state:** HCP keeps history; each deployment also saves `terraform/` state
  to R2.
- **Application data:** restic snapshots, restored automatically into a guest without data.
  An unreadable repository stops deployment; it must not start an empty application.

The live test still needs to prove Tailscale SSH root access, SFTP, and the guest
ProxyJump connection, in addition to HCP locking, DNS, and Google Drive access.
