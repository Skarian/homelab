# Set up and rotate lab credentials

[Install the Homelab CLI](cli.md#install-and-update) on the owner's computer
and run `homelab init` from any folder. No manual GitHub setup or local Git
clone is required. Setup creates a new public config repository under your
personal `github.com` account (default `homelab-config`, with starter config
files and 13 thin caller workflows pinned to one exact upstream Git SHA in
`Skarian/homelab`) or links an existing repository you own. Protected
`production` and `staging` environments and credentials stay on your
repository, and progress is saved in your lab's 1Password vault. There is no
setup server or bootstrap vault. Run setup only from a released CLI or
reviewed code because it uses your provider permissions.

## Move an unfinished lab

A lab vault belongs to one repository. If setup stopped before the lab was
ever deployed, for example in a combined `homelab` checkout, run
`homelab init --new homelab-config` to move it to its own repository.

Setup first checks that the old lab is unused. It refuses if `LAB_ENABLED` is
true, a first deployment was requested, the enrollment Worker is published,
`hosts.json` on `main` lists a host, a credential rotation is unfinished, a
staging environment exists or a workflow could still be running. Nothing is
created until those checks pass and you confirm the move.

| Kept | Replaced for the new repository |
| --- | --- |
| Vaults, Cloudflare tokens and buckets | GitHub token. The saved one is never used again. You paste a new one and revoke the old one. |
| Google Drive access | Tailscale trust for GitHub Actions. Setup removes the old one if it still matches the old repository, otherwise it tells you which ID to review. |
| Recovery key, installer code, passwords and contacts | 1Password service account. Setup creates a new one and asks you to revoke the old one. |
| | Saved credential check and preflight results |

The old repository's files, variables and secrets stay as they are. Setup no
longer works from there. After an interruption, use the command setup printed.
Until the move is saved in 1Password the lab still belongs to the old
repository, and setup checks and asks again.

## Start with a local check

Run `homelab doctor` on macOS, Linux or Windows from any folder. It works
with or without a linked repository (use `--tools-only` to skip repository
lookup). It checks the tools on PATH and reads local version and help output
where useful. It never signs in, installs software, opens a vault or runs a
package manager. A tool shown as found may still require a login. If a tool is
marked inaccessible, check it in the owner's normal terminal. An agent sandbox
can see a shortcut and still be unable to run its target. Check the selected
executable before proposing an upgrade.

If you're unsure about logins, `homelab doctor --providers` asks to check
GitHub and Cloudflare sessions, local Tailscale connection and 1Password
identity together. It may trigger an unlock prompt. It reports whether
each check passed, without printing account details, listing vaults or
reading items. A signed-out Cloudflare session, for example, prompts a
proposal to run `cf auth login`. That opens a browser and saves a local
session. Approve that separately, then retry the check.

Interactive `homelab init` can offer [GitHub web login](https://cli.github.com/manual/gh_auth_login)
or [Cloudflare login](https://developers.cloudflare.com/cf/get-started/) when
the CLI reports a missing or expired session. Review the separate prompt.
With Cloudflare, check [API Token Provisioning](https://developers.cloudflare.com/changelog/post/2026-10-01-account-api-token-provisioning/)
for the selected account. If that permission check is denied, setup can
offer `cf auth login --force`, which replaces the local session. It checks
access again before opening 1Password. An outage or an unknown error stops
setup. Doctor and previews leave sign-in to you.

For 1Password the check requests your [current user profile](https://www.1password.dev/cli/reference/management-commands/user)
with `op user get --me`. The desktop app may ask you to authorize the
terminal even when the app is open. `op whoami` can report no session
before that first request. If you decline or miss the prompt, the CLI
stops. Ask before retrying. Never inspect vaults to diagnose a sign-in.
If the terminal sets `OP_BIOMETRIC_UNLOCK_ENABLED=false`, it disables
desktop integration for that process even when the app setting is on.

On macOS, keep setup in a single terminal window or tab. [1Password reuses
authorization](https://www.1password.dev/cli/app-integration-security) for
the same account in that session. Locking the app or leaving the CLI idle
for ten minutes can trigger another prompt. If prompts repeat on consecutive
calls, decline the request and check the terminal session before retrying.

If setup reports a failed `op item get - (batch)`, it has already listed
the vaults and items. The CLI requests only the managed items in one batch
and stops on failure. Keep the operation name when reporting an error.
Leave out vault names, item IDs and raw provider output. On macOS and Linux,
the CLI uses `/bin/bash` and `/bin/cat` to pipe JSON into 1Password without
putting it in command arguments or temporary files.

Existing items can keep their fields in named or unnamed sections. Setup
uses the same field labels and IDs as the [1Password secret references](https://www.1password.dev/cli/secret-reference-syntax)
in the deployment workflows. A single match anywhere in the item is enough.
If several fields match, setup lists the affected environment, item and
field together before any writes. Check the listed items in 1Password.
Keep the intended field and rename conflicting labels, including any
that duplicate a built-in field ID. Moving a field to another section
alone does not disambiguate it. No separate vault scan is needed.

Setup checks the saved SSH key, installer OTP, contact addresses, provider
credentials, Drive settings and agreement URL together. Review any reported
problems as a batch before approving another read. An access denial or a
conflicting lab identity stops setup immediately.

If CLI integration is already enabled and the CLI sees no accounts on
macOS 27, [check the terminal app's permissions](https://www.1password.dev/cli/app-integration).
In System Settings → Privacy & Security → Files & Folders, find the app that
runs the command. This can be an editor or agent app. Look for “Data shared
by 1Password”. Ask before changing that permission, then quit and reopen
the affected app if the owner approves the change.

If you know the accounts are ready, go directly to `homelab init` from any
folder to minimize repeated reads. Add `--staging` to include
[interactive staging](staging.md) now or later. Pass `--repo owner/name` to
override the repository for one command. The wizard explains each batch before
proceeding.

- **Repository choice and creation** (when unlinked) lets you create a new
  public config repository under your personal `github.com` account (default
  `homelab-config`, containing neutral `config/domain`, trial-only
  `config/tunnels.json`, `terraform/placement.tf`, empty `{}` `hosts.json`,
  `README.md` and 13 thin caller workflows pinned to one exact upstream Git
  SHA in `Skarian/homelab`) or verify an existing repository you own. You add
  your own VM Terraform files later. If GitHub CLI needs OAuth `workflow`
  scope to publish the starter caller workflows, setup asks before running
  `gh auth refresh --hostname github.com --scopes workflow` on your signed-in
  GitHub CLI. You approve repository creation separately and choose whether to
  save `{repo, id}` locally in `~/.config/homelab/repository.json`. If creation
  is interrupted after GitHub returns the repository ID, setup saves that
  numeric ID in `~/.config/homelab/creating.json` so `homelab init --new NAME`
  can resume while the initial seed stays untouched. Failed creation requests
  are never retried automatically.
- **Provider settings** include GitHub ownership, workflows, variables, environment
  rules and secret names, Cloudflare zones, permissions and R2 buckets,
  and local Tailscale status. This step leaves 1Password alone.
- **Lab vault access** lists accessible vault names and IDs to resolve
  bindings. In the selected lab and optional staging vaults it lists item
  metadata including archived items, then loads only the managed entries,
  including their secret fields, in memory. It checks recovery vault
  identity only. Existing Tailscale clients can be tested by requesting
  short-lived tokens. The wizard also checks the recovery public key,
  workflows and applicable enrollment state.
- **Changes** include the missing settings, grants and verification steps
  shown in the plan. On an inactive repository, setup can
  [enable individual workflows](https://docs.github.com/en/rest/actions/workflows#enable-a-workflow)
  for future matching events. It lists their names before approval.
  Repository and organization restrictions still apply. You can decline
  before any vault or cloud changes.

`homelab init --new NAME --dry-run` previews only creating a new public
config repository with no changes and also supports `--allow-providers --json`.
`homelab init --dry-run` and `homelab credentials status` stop after the
provider and vault read steps and the plan. These commands can still ask to
unlock 1Password. The plan names the Google Drive connections you still need.
You can use a single personal Google account. The preview leaves your browser
and Downloads folder alone and makes no Google requests. An
[agent](cli.md#set-up-a-lab) can run approved batches for you. Have it explain
what will happen before you approve, including any browser actions.

## What you need once

Use Node.js 22.18 or later, OpenSSH and the four provider tools below. Git is
optional and needed only if you edit a local clone directly or rely on legacy
checkout fallback. Choose the intended account in each tool before starting.
Use an owner-only terminal with no transcript or debug logging. The wizard
uses hidden prompts for tokens. It shows the failing operation and provider
errors, filters known credentials and prints the
[private log path](diagnostics.md). Keep this output private.

| Tool | Prepare the owner session |
| --- | --- |
| [1Password CLI](https://developer.1password.com/docs/cli/get-started/) `op` | Enable [desktop integration](https://www.1password.dev/cli/app-integration). Doctor checks the user, vault, item and [service account](https://developer.1password.com/docs/cli/reference/management-commands/service-account/) flags. The account needs permission to create vaults and service accounts. |
| [GitHub CLI](https://cli.github.com/manual/gh_auth_login) `gh` | Sign in to your personal `github.com` account. Setup can offer `gh auth login --web` if signed out, ask to add OAuth `workflow` scope (`gh auth refresh --hostname github.com --scopes workflow`) before publishing starter caller workflows, create your public config repository, or verify an existing repository you own. |
| [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) `cf` | Use `cf auth login` with the active zone, R2 enabled and [account token provisioning](https://developers.cloudflare.com/changelog/post/2026-10-01-account-api-token-provisioning/) plus permission to manage the listed resources. |
| [Tailscale](https://tailscale.com/docs/reference/tailscale-cli) `tailscale` | Connect to the lab tailnet. Check `tailscale status`. Have an administrator session available for the initial trust setup and future issuer rotations. |

New Drive consent uses [rclone](https://rclone.org/drive/). For
staging use OpenSSL and either an existing certificate or
[lego](https://go-acme.github.io/lego/obtain/) 4 or 5. Git for Windows
usually provides OpenSSL. The wizard can reuse existing Drive grants
without the local rclone executable.

## First run or an existing partial setup

1. Run `homelab init` from any folder. When unlinked, choose to create a new
   public `github.com` config repository (default `homelab-config`,
   containing neutral `config/domain`, trial-only `config/tunnels.json`,
   `terraform/placement.tf`, empty `{}` `hosts.json`, `README.md` and 13 thin
   caller workflows pinned to one exact upstream Git SHA) or connect an
   existing GitHub repository you own. Approve adding GitHub CLI OAuth
   `workflow` scope if prompted, approve repository creation if creating a
   new lab, then choose whether to remember `{repo, id}` locally in
   `~/.config/homelab/repository.json`. After provider checks, a new
   repository lists the active domains in your signed-in Cloudflare profile
   using an interactive selector, or picks the only zone automatically. A
   preview saves nothing, so a later setup will ask again if you have several
   domains. On a second computer, run `homelab connect [OWNER/REPO]` (uses
   GitHub only) to verify and optionally save the repository, then rerun
   `homelab init` whenever you want to check or resume setup.
2. Review the vault read scope and confirm with `Yes` (default is `No`).
   After discovery, review the repository, domain, tailnet, URLs, vaults,
   permissions and proposed changes, then confirm to apply. For `example.com`,
   the default vaults are `example.com`, `example.com-recovery` and, with
   `--staging`, `example.com-staging`. The production vault contains
   `homelab-setup` with private progress and verification receipts. Keep it
   with the lab.
3. Confirm the owner, monitoring and certificate contact addresses. The
   suggested owner is the login of your local Tailscale device. Choose
   different addresses if necessary. Pick an existing LAN recovery public
   key or let OpenSSH generate an encrypted Ed25519 key in a new
   `~/.ssh/homelab-recovery-*/` directory. Enter the passphrase in
   OpenSSH. Keep a secure backup of the private key. Only the public key
   goes into 1Password. If interrupted, select the saved `.pub` file when
   you rerun setup. Review the Let's Encrypt agreement. These prompts run
   before setup writes cloud resources or vault items. Setup
   generates the installer OTP, deployment and monitoring passwords, and the optional
   staging password. Never paste a password, key or one-time code into
   a GitHub workflow input or a chat.
4. Follow the provider prompts below. Setup creates missing R2 buckets,
   grants and GitHub settings, then starts a protected **Credential check**
   on `main`. It compares item IDs and versions with the owner's receipt,
   checks the exact vaults visible to the job, and probes Worker, R2,
   tunnel, DNS and Tailscale access in production. Only random request
   identifiers and the environment name are workflow inputs.
5. You can resume with `homelab init` from any folder. An unchanged setup
   reuses its successful verification and performs no writes. It still reads
   providers. Initial vault reads are batched, and the same Node process runs
   the CLI calls. [1Password controls authorization](https://www.1password.dev/cli/app-integration-security).
   Keep setup in one terminal session. Locking the app or pausing for
   more than ten minutes can require another approval.

**Setup leaves activation switches, enrollment and USB media unchanged.**
It does not create VMs. The separate
[first-host checks](first-host.md#before-using-the-usb) include a
recovery-vault write test, phone and SSH key checks, tunnel adoption,
provider rehearsals and restore tests. Keep those checks before activation.

### Where the selection lives

GitHub's repository variable `LAB_DOMAIN` is authoritative so workflows and
standalone CLI commands share the same domain automatically. A new config
repository leaves [`config/domain`](../config/domain) neutral. If you work
inside a legacy local clone that already uses `config/domain`, checkout
fallback remains supported and setup leaves your own edits to that file
untouched without committing or pushing. Public installer media has no lab
configuration. Compare the address at boot with `homelab enrollment status`.

When you choose to remember a verified repository, the CLI writes only
`{repo, id}` (repository name and GitHub ID) to
`~/.config/homelab/repository.json`. Commands resolve the repository in order,
checking `--repo owner/name`, then `HOMELAB_REPO`, then
`~/.config/homelab/repository.json`, and finally an optional legacy local
checkout fallback. Protected `production` and `staging` environments and
credentials stay on your repository. `homelab update` updates only the CLI.
To update repository workflows manually, use a trusted release commit from
`Skarian/homelab` `main`, check all 13 caller files plus workflow input and
event compatibility, and review inventory, Terraform, host files, platform
placements, tunnel routes and domain changes before merging. A raw SHA from
someone else's fork is insufficient.

Later runs reuse the pinned domain. A legacy lab with existing credentials
and no `LAB_DOMAIN` starts from its checked-in domain. Existing
`OP_VAULT`, `RECOVERY_VAULT_ID` and `STAGING_VAULT` bindings are preserved.
An existing staging token without a vault setting keeps `homelab-staging`.
Setup stops on conflicting account, zone or vault identities. Run
`homelab init --staging` once before rotating a lab with legacy staging.

Use one lab per Cloudflare account and Tailscale network. The R2 buckets
`homelab-state` and `homelab-recovery`, the `homelab-enroll` Worker and
the tailnet tags and service names are shared names within those accounts.
Review any existing resources before approving.

### Where the owner is involved

- **GitHub** opens a [prefilled fine-grained token form](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
  for the enrollment Worker. Select just your lab repository, check Actions
  read and write, create the token and paste it into the hidden prompt.
  A test dispatch has to skip every job. Your `gh` login stays local.
- **Tailscale** asks for a new one-day personal API key. Paste it once.
  Setup checks that the key and this computer are on the same tailnet.
  It computes the missing [owners, network grants and SSH rules](operations.md#one-time-setup),
  asks Tailscale to validate the combined policy and shows the changes
  for approval. It preserves existing rules and comments. A rejected test,
  concurrent edit or externally managed policy stops the write.
  Setup verifies the result, issues the enrollment and dashboard clients
  and binds GitHub trust to each exact environment.
  The temporary key stays in memory. After setup succeeds, the CLI tries
  to revoke it if Tailscale confirms its ID, type, age and short lifetime.
  Revoke it yourself if prompted or after an interrupted run.
  Use `homelab init --review-policy` to check again after changing access
  outside setup. A normal rerun reuses the previous policy check for the
  same owner, tailnet and features so you can skip the temporary key.
- **Google Drive** opens [Personal mode](#connect-personal-google-drive)
  for each missing connection. Have your personal Google login ready.
- **Staging TLS** can use the lab DNS credential locally with
  [lego's Cloudflare provider](https://go-acme.github.io/lego/dns/cloudflare/).
  Alternatively, import the dedicated full chain and corresponding PEM key
  for `backup.staging.<domain>`. Only this certificate and key go into the
  staging TLS item. The staging job gets no production DNS token.

### Connect personal Google Drive

Use your regular Google account, including Google One. You don’t need a
Workspace subscription or the Google Cloud CLI. The wizard uses a separate project
for VM backups, disposable tests and, if selected, interactive staging.
That keeps test cleanup separate from your backups. Connections on the
same account share the same storage and upload budget.

1. Check the Google account in the browser when Homelab opens
   [Personal mode](https://support.google.com/cloud/answer/15544987?hl=en#personal-mode-onboarding).
   Only the account that creates the app can authorize it. Google may
   call the API group **Workspace** even for a personal account.
2. Use the new project Google offers. If an existing project is selected,
   choose **Create a new project**. Choose **Desktop app**, use the name
   shown in the terminal if asked, review the terms and click **Continue**.
   Click **Download JSON** before closing the dialog.
3. Setup watches your home Downloads folder while this prompt is open.
   It accepts one newly created `client_secret_*.json` after its size
   and modification time stabilize and checks the client ID against the
   filename. Press Enter to choose a different path or reuse a previous
   download. Use a regular file outside any Git repository. The original file
   stays on your computer. Keep it private.
4. Approve [per-file Drive access](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
   in the browser using the same account. If the Drive API needs activation,
   the wizard opens that project's API page. Click **Enable**, then retry
   from the terminal.
5. Check the email, **My Drive** and space available across Google services
   before confirming. If the account is wrong, choose **Choose another
   account** to start a new Personal project. A different account needs
   a separate approval.
   The wizard verifies the client and actual scope, then saves the grant
   and stable account ID in 1Password. The email and space figures stay
   in the local display. Staging must also fail to read a harmless private
   marker created by the backup app.

Once setup succeeds, remove the downloaded JSON files from your computer.
Homelab removes its temporary rclone files. Keep existing Google projects
and clients, including older External apps. Switching clients can hide
[files created by the original app](https://rclone.org/drive/#drive-file).
Rotation renews access with the original client and checks the account ID.

If Google rejects an old sign-in during setup, Homelab asks before opening
the original app for sign-in again. Use the account that owns the files.
An older connection may have no saved account ID. In that case, confirm
the email explicitly before Homelab saves the replacement in 1Password.
If you stop here, rerun the same setup command to resume.

For a running backup VM, use `homelab credentials rotate drive` with backup
deployments enabled. The VM has its own copy of the credential. The rotation
checks access to the existing backup store before switching the VM over.

### Permissions to review

* GitHub's `production` and `staging` environments allow only the `main`
  branch. The production service account can read the lab vault and read
  and write items only in recovery. Staging has its own read-only account.
  The wizard passes these tokens directly to the corresponding GitHub
  environment secrets. It preserves a configured account with the expected
  bindings. An older production account without a recovery binding needs a
  replacement. Review any other users of the old account before retiring it.
* The Worker deployment token needs Workers and account-wide R2 edit
  rights, including bucket deletion, because the existing Wrangler export
  and trial paths use the Cloudflare REST API. It also manages routes and
  DNS in the lab zone. The [R2 object permission](https://developers.cloudflare.com/r2/api/tokens/)
  used by the separate Terraform S3 credential covers only `homelab-state`.
  The tunnel token controls tunnels and zone DNS. The management and backup
  VMs each keep the dashboard DNS token to renew their HTTPS certificates.
  If either VM is compromised, someone could use the token to change
  **any DNS record in the lab zone**, including records for unrelated sites.
* Use the [tunnel plan and ownership check](operations.md#cloudflare-tunnels)
  for existing tunnels. Setup provisions the management token. The Deploy
  job owns routes and the trial connector. Setup preserves the legacy
  connector during migration.

## Rotate

```sh
homelab credentials rotate --dry-run
homelab credentials rotate
homelab credentials rotate cloudflare
homelab credentials rotate --all --staging
```

These are alternatives. With no group, `homelab credentials rotate` selects the routine groups
below. Combine named groups to limit the work. `--all` includes the additional
owner-consent groups. Omit `--staging` to leave staging credentials alone.

| Group | What changes |
| --- | --- |
| `access` | Installer OTP, deployment password and monitoring password. Active deployments also redistribute host reporting credentials derived from the deployment password. |
| `cloudflare` | Worker, tunnel, dashboard DNS and Terraform R2 tokens. |
| `tailscale` | Enrollment and platform join-key issuers. Stable GitHub federation registrations are checked and reused. |
| `platform` | Active labs only. Current host emergency passwords, placed dashboard console passwords and the configured PDM, PVE, PBS writer and OpenID credentials. |
| `staging` | Tester password. Included in routine rotation with `--staging`. |
| `github` | Additional consent for a fresh enrollment dispatch token and retirement of the old token. |
| `drive` | Renew offline consent under the original projects and accounts. A new grant does not prove the old one is invalid. Revoking an entire app can interrupt all its grants. |
| `vault` | New 1Password service accounts for the selected environments. Confirm retirement of previous accounts in 1Password after verification. |
| `certificate` | A new staging certificate and private key. Included by `--all --staging`. |

Rotation covers the named lab credentials. It preserves SSH private keys,
backup encryption keys and store identities, provider sign-ins, device
identities and internal service keys. Replacing those requires a separate
recovery or migration plan. Do not delete a recovery item and recreate it
under the same title. The item's identity can be part of the backup path.

### Interruption and recovery

Use one owner session at a time. Choose a quiet window with the affected
hosts and appliances running. Let enrollments, backup jobs and in-flight
deployments finish. For an active lab the wizard checks the deployed
ledger against `main` before starting. A protected credential rollout reads
existing placements from R2 and uses pinned host access. It republishes
enrollment and refreshes configured consumers. It skips Terraform apply,
storage bootstrap, tunnel reconciliation and workload deployment.

If interrupted, run `homelab credentials status` with the same staging
choice. Use the exact `homelab credentials rotate --resume ID`
command it prints. The saved request resumes its groups, follows an
already-dispatched run and reuses saved replacements. If the final save
could not be confirmed, the CLI also prints this command in the error.
It makes no changes if that rotation already finished and refuses a
different request. Without `--resume`, a rotation command can start a new
rotation if the last one finished. A failed setup resumes with `homelab init`.
An old managed Cloudflare or Tailscale token is retired only after the
selected checks and rollout succeed. Legacy grants with no ownership
receipt and provider accounts requiring a browser get a guided handoff.

There is no atomic switch across providers. An in-place Proxmox token
replacement can invalidate its predecessor immediately. During a partial
rollout a recovery Login may have a `homelab-next` field as well as its
previous password. Keep both until verification promotes the new value.
Use the independent recovery path if access is interrupted. Normal fleet
deployments wait for completion. Restore missing items from 1Password
history and rerun the same command. Do not clear pending receipts by hand.
