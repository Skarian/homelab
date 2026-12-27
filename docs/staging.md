# Interactive backup rehearsal

**Backup staging** gives an owner or an authorized tester time to inspect
an actual encrypted VM restore at `https://backup.staging.<domain>`. This
manual job uses disposable GitHub-hosted machines. It is off by default.
Pull requests test the recovery and login with local storage, a temporary
certificate and no tailnet or Drive credentials.

## What to expect

1. Run `homelab staging start` for up to 300 minutes. For a shorter session,
   use `homelab staging start --minutes 30`. The command dispatches
   **Actions → Backup staging** on `main`. Omit `--revision` for the
   dispatched commit or provide the full hash of a
   reviewed first-parent commit on that branch. Its staging and cleanup
   scripts must match the dispatched version. The range is 1–300 minutes.
2. Provisioning and the two-host backup test run first. The job saves
   two points for VM 302, fences the source, replaces the backup server and
   cache, restores the older point on a second host and verifies the guest.
   It also restores that point as 402 and backs it up in a new namespace.
3. Look for **Staging UI** in the running job log. Check the exact commit
   and UTC cutoff. The job writes the same details to its summary.
   Setup can shorten the session. Access ends at most 315 minutes after
   setup starts, leaving time for teardown within the
   [six-hour job limit](https://docs.github.com/en/actions/reference/limits).
4. Connect to Tailscale, open the displayed HTTPS URL and sign in as
   `tester@pam` with the password in the staging vault. In **rehearsal**
   inspect both points under `first` and the backup of 402 under `second`.
   The account has audit access. It cannot alter or delete backups.
   Use this session for testing the repository's backup behavior.
5. Check `homelab staging status`. Use `homelab staging stop` to request
   cancellation or let the session expire. Confirm
   removal as described below. Only one session can run at a time.

The service uses the native PBS interface on a test gateway. Its cache,
guest size, data volume and lifetime are deliberately small. Measure real
capacity and sustained throughput separately. If the hosted runner lacks
KVM, memory, scratch space or time, the session fails before advertisement.

## One-time isolation setup

Obtain approval for these account and network changes first. Keep
`LAB_STAGING` unset until the following checks pass.

Use [guided setup](credentials.md) with `--staging` to provision the
separate vault, GitHub environment, grants, marker, service and certificate.
Review the tailnet policy and perform the live checks below.

- Create an Actions environment named `staging` that permits deployments
  from `main` only. Keep all production secrets out of this environment
  and repository-wide secrets. Only the staging jobs use its credentials.
  Confirm production federation requires the exact production environment
  subject and has no wildcard trust.
- Use the same Google One account if desired. Create a staging-only Google Cloud
  project with its own published OAuth application
  with only [per-file Drive access](https://developers.google.com/workspace/drive/api/guides/api-specific-auth).
  Save a single `[gdrive]` rclone remote with `type = drive`, `scope = drive.file`,
  its own `client_id`, `client_secret` and `token`. No shared drive, alternate
  remote or production token. Pin the staging client ID in
  `STAGING_DRIVE_CLIENT_ID` independently of the credential. Record the user’s
  [Drive permission ID](https://developers.google.com/workspace/drive/api/reference/rest/v3/about/get)
  in `STAGING_DRIVE_ACCOUNT`. Google must report the same OAuth client
  and only `drive.file` on the live access token. Use the ID of a harmless
  private file created through the production backup client for
  `STAGING_DENIED_FILE`. Confirm that production can still read that
  file when commissioning and after changes.
  Staging must get 404 for its metadata. A missing sentinel would also
  return 404, so this check supplements the client, account and scope checks.
  Never share production files with the staging app. Both apps consume the
  same storage and upload budget when they share a Google account.
- Run [`homelab init --staging`](credentials.md) to create the separate
  `<domain>-staging` 1Password vault. The wizard records its name in
  `STAGING_VAULT` and preserves existing `homelab-staging` links.
  The staging and cleanup jobs share this setting. Store the remote
  in `backup/rclone-config`, a random password of at least 32 characters
  without line breaks in `backup/password` and a dedicated trusted TLS
  certificate for just `backup.staging.<domain>` in `tls/chain-base64`
  with its matching unencrypted key in `tls/key-base64`. Encode each PEM
  value as single-line base64, leaf first in the chain. Renew that
  certificate outside the runner before it expires. No wildcard, zone
  edit key or production certificate belongs here. Use a read-only service
  account scoped to this vault for `STAGING_VAULT_TOKEN`.
- Create a [Tailscale Service](https://tailscale.com/docs/features/tailscale-services)
  named `svc:backup-staging` on TCP 443. Put its stable IPv4 address in
  `STAGING_VIP` and a DNS-only A record at `backup.staging.<domain>`.
  The record can remain in place between runs. No public proxy or Funnel.
- Bind the staging [federated credential](https://tailscale.com/docs/features/workload-identity-federation)
  to the exact subject `repo:<owner>/<repo>:environment:staging`, restricted
  to `tag:backup-staging` only. Set `STAGING_CLIENT_ID` and `STAGING_AUDIENCE`.
  Approve advertisements solely from that tag. Grant testers access to
  the service alone. Give the staging tag no outbound grants to any
  tailnet devices, subnets or home networks. Remove broader grants that
  would override isolation. Use tailnet policy tests to assert these
  denials for host, CI, management, backup and home subnet addresses.
  The runner declines subnet routes and tailnet DNS.

Merge the following entries into the existing tailnet policy after
substituting the actual test identity.

```json
{
  "tagOwners": {"tag:backup-staging": ["autogroup:admin"]},
  "autoApprovers": {"services": {"svc:backup-staging": ["tag:backup-staging"]}},
  "grants": [
    {"src": ["tester@example.org"], "dst": ["svc:backup-staging"], "ip": ["tcp:443"]}
  ]
}
```

Set the two secrets `STAGING_DENIED_FILE` and `STAGING_VAULT_TOKEN` in the
staging environment. Set the six `STAGING_` variables above there too.
Enable the repository variable `LAB_STAGING=true` last. The owner can
dispatch from `main`. Use a new run for each session. A rerun of the
original staging job skips provisioning.

## Verify teardown

The runner withdraws the temporary advertisement, destroys the Proxmox
machines, stops writers and checks deletion of its marked Drive prefix.
Check for **Staging backup removed**. The Tailscale action logs out its
ephemeral node. Verify that the service no longer serves the session.

If cancelled or failed, inspect **Staging recovery cleanup**. A fresh
runner checks only the original run ID and attempt. It verifies the
staging account, unique path, owner marker and allowed contents before
deleting anything. Absence is success. A conflicting marker or multiple
paths require inspection. Re-run the cleanup job after a transient error.
Keep the staging environment, account and OAuth client unchanged through
cleanup. Switching clients can hide leftover files from `drive.file`. If Actions or
the provider is unavailable, confirm the session is offline and check
cleanup again when it returns.

For initial acceptance, test a short expiration and a separate cancellation.
Verify access from the authorized device, denial for another identity,
production isolation, the two backup generations, and removal of both the
advertisement and staged data. Record the actual duration and resource use.
