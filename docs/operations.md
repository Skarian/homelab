# Operations

How the implemented pieces are set up and used. Status and evidence live in the
[architecture plan](architecture-plan.md#build-status).

## One-time setup (not yet done)

These deployment integrations are not configured; the live path has not run.
Existing personal accounts can be used. Store credentials where listed, never in Git.

| Service | Create | Store as |
| --- | --- | --- |
| GitHub | Environment `production`, deployments from `main` only | (holds the secrets below) |
| HCP Terraform | Organization, workspace `homelab` in **Local** execution mode, API token | var `TF_CLOUD_ORGANIZATION`, secret `TF_API_TOKEN` |
| Cloudflare | API token: Workers Scripts and Routes edit, DNS edit on `skaria.cloud`, R2 edit; R2 bucket `homelab-recovery` | secret `CLOUDFLARE_API_TOKEN`, vars `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID` |
| Tailscale | Federated identity for this repo with tag `tag:ci`; OAuth client with `auth_keys` (tag `tag:homelab`) and device read for the Worker | vars `TAILSCALE_FEDERATED_CLIENT_ID`, `TAILSCALE_FEDERATED_AUDIENCE`; Worker secrets `TAILSCALE_CLIENT_ID`, `TAILSCALE_CLIENT_SECRET` |
| GitHub token for the Worker | Fine-grained token, this repo, Actions read/write | Worker secret `GITHUB_TOKEN` |
| Deploy token | `openssl rand -hex 32` | secret `ENROLL_DEPLOY_TOKEN` and Worker secret `DEPLOY_TOKEN` |
| USB token | `openssl rand -hex 32`, kept on the computer that builds the USB | Worker secret `USB_TOKEN_SHA256` (its SHA-256) |
| Google Drive | rclone remote named `gdrive` (`rclone config`, own OAuth client); restic password also kept in 1Password | secrets `RCLONE_DRIVE_CONFIG` (the config text), `RESTIC_PASSWORD` |
| Recovery SSH key | Key pair kept offline or in 1Password | var `RECOVERY_SSH_KEY` (public key) |

Worker secrets are set with `npx wrangler secret put NAME` in `enroll/`.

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

Automatic discovery is implemented and passes the Worker tests; its real-image
trial is pending. Smallest-disk selection already passed its
[GitHub trial](https://github.com/Skarian/homelab/actions/runs/48687114405), including Secure Boot.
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
