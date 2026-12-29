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

- Setup creates an Actions environment named `staging` restricted to `main`. Keep all production secrets out of this environment
  and repository-wide secrets. Only the staging jobs use its credentials.
  Confirm production federation requires the exact production environment
  subject and has no wildcard trust.
- The [guided Drive setup](credentials.md#connect-personal-google-drive)
  uses a separate Personal project for staging. You can use the same
  Google account as production. Keep existing staging clients in place.
  The wizard saves a single `[gdrive]` rclone remote with `type = drive`, `scope = drive.file`,
  its own `client_id`, `client_secret` and `token`. No shared drive, alternate
  remote or production token. Setup pins the staging client ID in
  `STAGING_DRIVE_CLIENT_ID` and the user's
  [Drive permission ID](https://developers.google.com/workspace/drive/api/reference/rest/v3/about/get)
  in `STAGING_DRIVE_ACCOUNT`. Google must report the same OAuth client
  and only `drive.file` on the live access token. Before saving a new staging
  grant, setup confirms production can read a harmless private file created
  through the production backup client. Its ID goes in `STAGING_DENIED_FILE`.
  Staging must get 404 for its metadata. A missing sentinel would also
  return 404, so this check supplements the client, account and scope checks.
  Never share production files with the staging app. Both apps consume the
  same storage and upload budget when they share a Google account.
- Run [`homelab init --staging`](credentials.md) to create the separate
  `<domain>-staging` 1Password vault. The wizard records its name in
  `STAGING_VAULT` and preserves existing `homelab-staging` links.
  The staging and cleanup jobs share this setting. Setup stores the
  separate rclone configuration and generated password in `backup`. It
  stores the trusted certificate chain and private key for
  `backup.staging.<domain>` in `tls`, encoded as single-line base64.
  Use `homelab credentials rotate certificate --staging` before expiry.
  No wildcard, zone edit key or production certificate belongs here.
- Setup provisions a [Tailscale Service](https://tailscale.com/docs/features/tailscale-services)
  named `svc:backup-staging` on TCP 443 and checks its address against
  `STAGING_VIP` and a DNS-only A record at `backup.staging.<domain>`.
  This private record can remain between runs.
- Setup binds the [federated credential](https://tailscale.com/docs/features/workload-identity-federation)
  to `repo:<owner>/<repo>:environment:staging` with only `tag:backup-staging`.
  It saves `STAGING_CLIENT_ID` and `STAGING_AUDIENCE`. Review the
  proposed service auto-approver and tester access before accepting.
  For existing clients, `homelab init --staging --review-policy` checks again.
  Setup refuses conflicting service approvers and broad source rules that
  let staging initiate connections. Check tailnet policy tests for host,
  CI, management, backup and home subnet isolation.

Setup writes `STAGING_DENIED_FILE` and `STAGING_VAULT_TOKEN` in the staging
environment, along with its six variables. Only the staging vault is
visible to that read-only account.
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
