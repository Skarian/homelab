# Set up and rotate lab credentials

Fork the repository into your personal GitHub account, enable Actions
in your fork and clone it as `origin`. Use a trusted checkout of `main`
on the owner's computer. [Install the Homelab CLI](cli.md#install-and-update)
and use your existing provider sign-ins. The command keeps progress in the
lab's 1Password vault. There is no setup server or bootstrap vault. Never run it from an
unreviewed branch. Anyone who controls this code would have your provider
permissions.

## Start with a local check

Run `homelab doctor` on macOS, Linux or Windows. Outside a checkout use
`homelab doctor --tools-only`. It checks the tools on PATH and reads local
version and help output where useful. It never signs in, installs software,
opens a vault or runs a package manager. A tool shown as found may still
require a login. If a tool is marked inaccessible, check it in the owner's
normal terminal. An agent sandbox can see a shortcut and still be unable to
run its target. Check the selected executable before proposing an upgrade.

If you're unsure about logins, `homelab doctor --providers` asks to check
GitHub and Cloudflare sessions, local Tailscale connection and 1Password
identity together. It may trigger an unlock prompt. It reports whether
each check passed, without printing account details, listing vaults or
reading items. A signed-out Cloudflare session, for example, prompts a
proposal to run `cf auth login`. That opens a browser and saves a local
session. Approve that separately, then retry the check.

For 1Password the check requests your [current user profile](https://www.1password.dev/cli/reference/management-commands/user)
with `op user get --me`. The desktop app may ask you to authorize the
terminal even when the app is open. `op whoami` can report no session
before that first request. If you decline or miss the prompt, the CLI
stops. Ask before retrying. Never inspect vaults to diagnose a sign-in.
If the terminal sets `OP_BIOMETRIC_UNLOCK_ENABLED=false`, it disables
desktop integration for that process even when the app setting is on.
If repeated authorizations would be disruptive, review the
[session-only option](#avoid-desktop-unlock-prompts) before running setup.

If CLI integration is already enabled and the CLI sees no accounts on
macOS 27, [check the terminal app's permissions](https://www.1password.dev/cli/app-integration).
In System Settings → Privacy & Security → Files & Folders, find the app that
runs the command. This can be an editor or agent app. Look for “Data shared
by 1Password”. Ask before changing that permission, then quit and reopen
the affected app if the owner approves the change.

If you know the accounts are ready, go directly to `homelab init` to
minimize repeated reads. Add `--staging` to include [interactive staging](staging.md)
now or later. The wizard explains each batch before proceeding.

- **Provider settings** include GitHub ownership, variables, environment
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
  shown in the plan. Review this even on a repeat run. You can decline
  before any setup writes.

`homelab init --dry-run` and `homelab credentials status` stop after the
two read steps and the plan. These commands can still ask to unlock
1Password. They show missing tools and what to have ready for that plan,
including how many Google Desktop client files you need. Each client needs
its own Google Cloud project. You can use one Google account for all of them.
An [agent](cli.md#set-up-a-lab) can run approved batches for you. Have it
explain what will happen before you approve, including any browser actions.

## Avoid desktop unlock prompts

With [desktop integration](https://www.1password.dev/cli/app-integration-security),
1Password normally reuses authorization for the same account in one terminal
session. Expect the first approval to last until the app locks, the session
is idle for ten minutes, or twelve hours have elapsed. Changing terminals
or launching commands from an agent can change which session 1Password sees.
The CLI cannot count desktop prompts. If they repeat, decline the request.
Setup stops. Keep the same terminal open for the whole run when possible.

For a run with **desktop unlock disabled**, use `homelab init --no-unlock`
from a private terminal with an existing [manual 1Password CLI session](https://www.1password.dev/cli/sign-in-manually).
The flag also works with `doctor --providers`, `credentials status` and
`credentials rotate`. It [disables desktop integration](https://www.1password.dev/cli/environment-variables)
only for this command's `op` processes. With no exported session the command
stops locally before contacting providers. It never starts a sign-in or falls
back to a desktop prompt. Plan approvals and provider consent still apply.

**Owner only.** 1Password recommends desktop integration for stronger
isolation. A manual session can be accessible to other processes running
as you. Keep it out of agent shells, chat, logs, shell profiles and scripts.
If you already signed in manually in this terminal, skip the sign-in below.

In a new, private terminal with a trusted `op` executable, use the commands
for your shell. If this computer has only used the desktop app, replace
`op signin` inside the second command with [`op account add --signin`](https://www.1password.dev/cli/reference/management-commands/account)
**once**. That registers a local CLI account. Enter the sign-in address,
email, Secret Key, password and any verification code directly in 1Password's
prompt. Never run the inner command on its own or share its output.

On macOS with zsh or bash, or on Linux with bash, run

```sh
export OP_BIOMETRIC_UNLOCK_ENABLED=false
eval "$(op signin)"
homelab init --no-unlock
```

On Windows with PowerShell, run

```powershell
$env:OP_BIOMETRIC_UNLOCK_ENABLED = 'false'
Invoke-Expression "$(op signin)"
homelab init --no-unlock
```

If you prefer a preview, append `--dry-run`. A manual session expires
after 30 minutes of inactivity. If you lose the session, sign in again.
Repeat `init` with the same flags. For a rotation use the [specific retry
command](#interruption-and-recovery). Check any interrupted service account
handoff before confirming a retry. Run `op signout` when finished with
this session and close the temporary terminal to discard its settings.

## What you need once

Use Node.js 22.18 or later, Git, OpenSSH and the four provider tools below.
Choose the intended account in each tool before starting. Use an owner-only
terminal with no transcript or debug logging. The wizard suppresses CLI
diagnostics that may contain secrets and uses hidden prompts for tokens.

| Tool | Prepare the owner session |
| --- | --- |
| [1Password CLI](https://developer.1password.com/docs/cli/get-started/) `op` | Use [desktop integration](https://www.1password.dev/cli/app-integration) or a [manual session](#avoid-desktop-unlock-prompts). Doctor checks the user, item and [service account](https://developer.1password.com/docs/cli/reference/management-commands/service-account/) flags. The account needs permission to create vaults and service accounts. |
| [GitHub CLI](https://cli.github.com/manual/gh_auth_login) `gh` | Run `gh auth login --web` as the repository owner. The GitHub `origin` must have `main` as its default branch and contain the enabled Deploy and Credential check workflows. |
| [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/) `cf` | Use `cf auth login` with the active zone, R2 enabled and [account token provisioning](https://developers.cloudflare.com/changelog/post/2026-10-01-account-api-token-provisioning/) plus permission to manage the listed resources. |
| [Tailscale](https://tailscale.com/docs/reference/tailscale-cli) `tailscale` | Connect to the lab tailnet. Check `tailscale status`. Have an administrator session available for the initial trust setup and future issuer rotations. |

New Drive consent uses [rclone](https://rclone.org/drive/). For
staging use OpenSSL and either an existing certificate or
[lego](https://go-acme.github.io/lego/obtain/) 4 or 5. Git for Windows
usually provides OpenSSL. The wizard can reuse existing Drive grants
without the local rclone executable.

## First run or an existing partial setup

1. Run `homelab init`. A new fork lists the active domains in your signed-in
   Cloudflare profile. Choose a number or enter a listed domain. If
   there's just one, setup proposes it automatically. A preview saves
   nothing, so a later setup will ask again if you have several domains.
2. Review the vault read scope. After discovery, review the repository,
   domain, tailnet, URLs, vaults and proposed
   changes. Type `yes` to apply. For `example.com`, the default vaults are
   `example.com`, `example.com-recovery` and, with `--staging`,
   `example.com-staging`. The production vault contains `homelab-setup`
   with private progress and verification receipts. Keep it with the lab.
3. Confirm any missing dashboard owner and contact details, select the LAN
   recovery **public** key and review the Let's Encrypt agreement. The
   matching private key stays with you. These prompts and key validation
   finish before setup changes the checkout or writes to a provider.
   Setup generates the
   installer OTP, deployment and monitoring passwords, and the optional
   staging password. Never paste a password, key or one-time code into
   a GitHub workflow input or a chat.
4. Follow the provider prompts below. Setup creates missing R2 buckets,
   grants and GitHub settings, then starts a protected **Credential check**
   on `main`. It compares item IDs and versions with the owner's receipt,
   checks the exact vaults visible to the job, and probes Worker, R2,
   tunnel, DNS and Tailscale access in production. Only random request
   identifiers and the environment name are workflow inputs.
5. Rerun the identical setup. An unchanged setup reuses its successful
   verification and performs no writes. It still reads providers. Initial
   vault reads are batched, and the same Node process runs the CLI calls.
   [1Password controls authorization](https://www.1password.dev/cli/app-integration-security).
   Keep setup in one terminal session. Locking the app or pausing for
   more than ten minutes can require another approval.

**Setup leaves activation switches, enrollment and USB media unchanged.**
It does not create VMs. The separate
[first-host checks](first-host.md#before-using-the-usb) include a
recovery-vault write test, phone and SSH key checks, tunnel adoption,
provider rehearsals and restore tests. Keep those checks before activation.

### Where the selection lives

Setup saves the domain as the GitHub Actions repository variable
`LAB_DOMAIN` so runners use it immediately. It also updates the local
[`config/domain`](../config/domain) used by local
commands. It leaves your changes to that file alone and never commits
or pushes. You can commit this one non-secret file through your usual
review process. Run `homelab init` in a fresh clone to synchronize the local
file if you have not committed it. Public installer media has no lab
configuration. Compare the address at boot with `homelab enrollment status`.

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

- **GitHub** opens the fine-grained token form for the enrollment Worker.
  Select this repository only, with Actions read and write. Paste the
  token into the hidden local prompt. A test dispatch has to skip every
  job. Your personal `gh` session stays on the computer.
- **Tailscale** needs a temporary API access token to manage trust
  credentials beyond the device's local session. The wizard displays
  [policy additions](operations.md#one-time-setup) and the staging rules
  when requested. Merge them with existing rules, review broad grants
  and create a one-day API token. Setup checks your connected device,
  the issuer, exact GitHub environment subjects and tags. Retire the
  temporary token in the admin console when finished. The wizard never
  replaces your tailnet policy or saves that token.
- **Google Drive** uses a published Desktop OAuth app per purpose. Use
  separate Google Cloud projects for VM backups, disposable tests and
  optional staging. The same Google One account works for all three.
  In each project enable the Drive API, publish an External app with
  [per-file access](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
  and download the Desktop client JSON outside Git. The wizard asks for
  the path and opens consent via rclone. It verifies the actual scope,
  client and Drive account. Staging also has to get a 404 when it tries
  to read an empty production-owned marker. Remove the downloaded JSON
  securely after verification. The wizard removes its temporary rclone files.
- **Staging TLS** can use the lab DNS credential locally with
  [lego's Cloudflare provider](https://go-acme.github.io/lego/dns/cloudflare/).
  Alternatively, import the dedicated full chain and corresponding PEM key
  for `backup.staging.<domain>`. Only this certificate and key go into the
  staging TLS item. The staging job gets no production DNS token.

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
  The tunnel token controls tunnels and zone DNS. The ACME token on the
  appliances can edit **all DNS records in the lab zone**.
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
and `--no-unlock` choices. Use the exact `homelab credentials rotate --resume ID`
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
