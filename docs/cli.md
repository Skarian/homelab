# Homelab CLI

## Install and update

Use Node.js 22.18 or later with npm on macOS, Linux or Windows. Node 24
is a good default. Use a writable global npm prefix on your PATH. Install
the compiled bundle from [GitHub Releases](https://github.com/Skarian/homelab/releases)
with one command.

```sh
npm install --global --ignore-scripts https://github.com/Skarian/homelab/releases/latest/download/homelab.tgz
```

```sh
homelab --version
homelab --help
homelab doctor --tools-only
```

On Windows, use `npm.cmd` and `homelab.cmd` if PowerShell blocks npm script
shims. The release archive bundles its terminal UI libraries and third-party
notices into `dist/` with no runtime npm dependencies. Downloading a release
from GitHub requires network access, while `npm install` of the downloaded
archive runs offline with `--ignore-scripts` and needs no Python, TypeScript
compiler or npm registry access. npm manages the executable and shell shims.

`homelab update --check` reads public release metadata. `homelab update` downloads a
newer stable version from `Skarian/homelab`, checks its size and GitHub
SHA-256 digest, then installs and tests it under a temporary prefix.
It saves the installed version for rollback before replacing it and
checks the new installation. If rollback fails it reports where to find
the saved package. After an interruption, check `homelab --version` and
whether another update is running. A stale `.homelab-update.lock` in
the global npm prefix prevents concurrent replacement.

For a specific version, use that release's `homelab.tgz` link in the install
command. Each release also includes `SHA256SUMS`. The GitHub release and its
checksum share one source of trust. `homelab update` updates only the CLI
and leaves your GitHub repository, workflow SHA pins, lab, hosts and
credentials untouched. To update repository workflows manually, use a trusted
release commit from `Skarian/homelab` `main`, check all 13 caller files plus
workflow input and event compatibility, and review inventory, Terraform, host
files, platform placements, tunnel routes and domain changes before merging.
A raw SHA from someone else's fork is insufficient.

## Set up a lab

Follow [guided setup](credentials.md) from any folder on your computer. No
local Git clone is required. Git is optional and needed only for direct local
edits or legacy checkout fallback.

Start with `homelab doctor`. It works with or without a linked repository,
checks tool availability and checks the 1Password options used by setup. It
leaves provider sign-ins unchecked and never runs a package manager. Optional
tools can stay absent until the corresponding feature is needed.

When a command needs your GitHub repository, the CLI checks sources in order,
first `--repo owner/name` (one-command override on setup, credentials,
`preflight`, `activate`, `host add` and normal operations), then
`HOMELAB_REPO`, then the verified link saved in
`~/.config/homelab/repository.json` (which stores only the repository name
and GitHub ID), and finally an optional legacy local checkout fallback.

Choose the next command based on what you want to review.

| Command | What you approve |
| --- | --- |
| `homelab doctor --providers` | Check provider access. 1Password may ask you to authorize this terminal to read your own profile. No vault listing or item access. |
| `homelab init` | When unlinked, choose a new public `github.com` personal config repository (default `homelab-config`, containing neutral `config/domain`, trial-only `config/tunnels.json`, `terraform/placement.tf`, empty `{}` `hosts.json`, `README.md` and 13 thin caller workflows pinned to one exact upstream Git SHA) or connect an existing owned repository. Approves GitHub CLI OAuth `workflow` scope if needed, repository creation, local remember, provider reads, 1Password vault reads and the setup plan separately. Rerunning resumes or checks a linked lab. |
| `homelab init --new NAME --dry-run` | Preview only creating a new public config repository under your `github.com` account with no changes. Supports `--allow-providers --json`. |
| `homelab init --new NAME` with an unfinished lab | Offer to [move that lab](credentials.md#move-an-unfinished-lab) to the new repository. Refused if the old one was ever deployed. |
| `homelab connect [OWNER/REPO]` | On a second computer, use `gh` alone to verify ownership of an existing lab repository and optionally save `{repo, id}` locally in `~/.config/homelab/repository.json`. Ready for normal commands once their own prerequisites are present. |
| `homelab init --dry-run` or `homelab credentials status` | Check providers and 1Password vaults, then stop after showing the plan. |
| `homelab init --review-policy` | Recheck the saved Tailscale setup with a fresh temporary key, even when no credentials are missing. Review the proposed rules before applying them. |
| `homelab host add node01` | Propose one new host in a public GitHub PR based on `main`. Use this for the first host and for day-two additions after activation. Review and merge separately. |
| `homelab preflight` | First-time verification. Checks the LAN recovery key in 1Password and runs credential, recovery, USB, live provider and encrypted backup rehearsals using real provider quotas. |
| `homelab activate` | First-time launch after preflight. Publishes the enrollment service from the tested commit, verifies the closed gate and turns on future deployments from `main`. |
| `homelab credentials rotate --dry-run` | Review the read steps and the selected rotation plan. |

Use `--dry-run` with `host add`, `preflight` or `activate` to stop after the
read checks and preview. Pass `--repo owner/name` on any setup, credential,
`preflight`, `activate` or `host add` command to target a repository for that
run only. `host add` and `connect` need only GitHub. `preflight` and
`activate` read the lab vault and require completed setup. None of these
commands opens enrollment or writes a USB.

If an agent is helping, have it explain the intended batch and its effects
first. The agent runs the approved commands. You handle the browser consent
or unlock prompts. It should pause if another permission, installation or
change becomes necessary.

For a new config repository, select a listed Cloudflare zone or pass
`--domain example.org` to `init`. You add your own VM Terraform files under
`terraform/hosts/` later. Protected `production` and `staging` environments
and credentials stay on your repository. GitHub `LAB_DOMAIN` is authoritative
and a new repository keeps `config/domain` neutral. If repository creation
stops after GitHub returns the numeric ID, the CLI saves it in
`~/.config/homelab/creating.json` so `homelab init --new NAME` can resume
while the initial seed stays untouched. Failed creation requests are never
retried automatically. Add `--staging` to include the optional backup
rehearsal. The wizard saves its progress in 1Password. Repeat `init` from any
folder to resume setup. For interrupted rotations, use the `--resume` command
printed by `homelab credentials status` or the final save error. This prevents
a second rotation after a lost reply. See
[credential groups and approvals](credentials.md#rotate) before changing live
credentials. Continue with the
[first-host checks](first-host.md#before-using-the-usb) before preparing a USB.

## USB and enrollment

These commands work in PowerShell and the macOS terminal. The installer-only
build stays isolated with no lab configuration inside. Downloading the generic
installer needs only the CLI and public GitHub access. You can do this from
any folder, for example your Downloads directory.

| Command | What happens |
| --- | --- |
| `homelab usb download --dry-run` | Read public release metadata and show the file path, size and checksum. |
| `homelab usb download` | Ask before saving `homelab-installer.iso`. Verify its size and SHA-256 from disk. An existing file is checked and never replaced. |
| `homelab usb verify "my installer.iso"` | Check a named file against the current public installer. Use another filename to keep a previous version. An older official installer is named as such, not reported as damaged. |

If no installer release exists, the CLI stops. The CLI and USB have
separate releases. A release checksum checks the download against GitHub.
It cannot establish trust in whoever published it. Follow the
[media guide](operations.md#usb-image) to flash the selected USB.

Once the Worker is deployed, run the following commands from any folder on a
linked computer (or pass `--repo owner/name`), separately from downloading or
flashing media.

| Command | What happens |
| --- | --- |
| `homelab enrollment status` | Show the trusted HTTPS address, enrollment gate and each host's declared and recorded generation. |
| `homelab enrollment open --dry-run` | Preview the change, including whether the gate is locked. |
| `homelab enrollment open` | Confirm the inventory, open the gate or clear a lockout, then read it back. |
| `homelab enrollment close` | Close the gate and cancel outstanding grants. A machine that already received its install answer can still finish. |

These owner commands ask before checking GitHub settings and before
reading the private setup receipt and deployment login in 1Password.
Status uses a derived read-only password. Opening and closing require
separate confirmation, and repeating the same state leaves it alone.
After an uncertain result check `homelab enrollment status` before
trying again. Scoped operations and inventory credentials cannot open
enrollment. Keep the rotating installer code between you and the
verified console.

## Day-to-day use

Run `homelab help`, `homelab vm` or `homelab backup restore --help` to
see commands, arguments and flags. Once linked with `homelab init` or
`homelab connect`, every command works from any folder. Use `--repo OWNER/REPO`
or `HOMELAB_REPO` to target another repository for one command. On day two,
add another host with `homelab host add NAME`, merge the PR to `main`, wait
for Deploy to finish, check `homelab enrollment status` and run
`homelab enrollment open` when ready, then monitor with `homelab status` and
`homelab health --live`. The owner needs authenticated `gh` and `op` sessions
for private reads. The CLI checks the repository, domain and vault IDs against
the private setup receipt before loading credentials.

```sh
homelab status
homelab health
homelab health --live --host first
homelab alerts list
homelab alerts mute
homelab alerts resume
```

`status` summarizes the monitoring Worker, jobs, backup reports and
dashboard URLs. `health` fails if the inventory is empty, enrollment is
incomplete, a current report is missing or at least 15 minutes old, a
platform VM is not ready yet, or an incident is open. `--host` limits this to one host's incidents.
`--live` adds a PDM inventory check and a separate query to each verified
remote over Tailscale. If that check is unavailable, the monitoring results
still appear and `health` exits with 4. While `LAB_MONITORING` is off, both
commands list the hosts and say that monitoring is off. JSON output then has
`monitoring: false` and `healthy: null`. Muting affects email only. See [monitoring](monitoring.md).

```sh
homelab host list
homelab host inspect first
homelab host capacity
homelab host devices first
homelab vm list --host first
homelab vm inspect delphi
homelab vm ssh delphi --alias my-delphi --user owner
```

Host and VM details use read-only Proxmox access. `host capacity` includes
stopped guests and larger pending allocations, with one vCPU per host thread
and 2 GiB reserved for the host. It reports physical free storage.
Only Deploy can check the full volume commitments and storage reserves.
Unavailable hardware categories are listed separately. Only root can list USB
devices, so `host devices` prints the command for that. Add `--host` and
use a numeric VM ID to resolve ambiguous names. `vm ssh` runs interactive
OpenSSH with strict host-key checking. Configure the trusted alias and
known host key first. The default alias is the VM name.

## Turn on features

An active lab starts with every optional feature off. `homelab feature list`
shows which are on, what each one unlocks and what it still needs. It reads
GitHub only.

```sh
homelab feature list
homelab feature enable vm-backup --dry-run
homelab feature enable vm-backup --host first
```

| Feature | Also turns on | Needs a VM | Runs Deploy |
| --- | --- | --- | --- |
| `dashboards` | | management or backup | yes |
| `platform` | `dashboards` | management | yes |
| `sso` | `dashboards` | management | yes, after a Tailscale rules review |
| `power` | `dashboards`, `platform` | management | only if `platform` was off |
| `vm-backup` | `dashboards` | backup | yes |
| `monitoring` | | | yes |
| `staging` | | | no, but run `homelab init --staging` first |

`feature enable` asks before it reads the lab vault, then shows its plan and
asks again before it changes anything. There is no `--yes`. An agent can
preview with `--dry-run --allow-vaults --json`.

If the feature needs a VM without a host, the command opens a pull request
that changes only `terraform/placement.tf`, then stops. It checks free RAM and
storage first when it can reach the host. Merging starts a Deploy that creates
the VM. Wait for that Deploy, then run the same command again. Moving a VM to
another host later is not supported here.

Otherwise it sets the GitHub variables and follows a full Deploy. Run the same
command again after any interruption. It picks up a Deploy that is still
running and changes nothing once the feature is on.

- **Deploy failed.** The new switches go back to `false`, so other deploys
  work as before. Anything already installed stays for the next attempt.
- **Result unknown.** A lost connection leaves the switches on. The command
  says which ones. If that Deploy fails, later deploys can fail too, so run
  the command again to settle it.

The first `vm-backup` run sets up the empty backup location. This never
replaces existing backups. If you rebuilt the backup VM, Deploy refuses and
you need the [recovery steps](../platform/README.md#encrypted-vm-backups).
Alert emails start muted after `monitoring`. Use `homelab alerts resume`.

## Diagnose a failure

Every command keeps a private local log. Run `homelab logs` for the latest
one that failed or did not finish. It works offline. Look for
the operation that failed and the provider's explanation before repeating
a command. Use `homelab logs --run 12345` for failed GitHub Actions steps.
The [diagnostics guide](diagnostics.md) covers private Worker history,
Cloudflare R2 files, permissions, retention and reading a previous attempt.

## Controlled operations

Terraform in your lab repository remains the source of truth for persistent
changes. Review [power permissions](../platform/README.md) before enabling
power requests. Use explicit owner instructions for every power action.

```sh
homelab vm stop delphi --host first --dry-run
homelab vm start 202 --host first --dry-run
homelab vm reboot delphi --host first --dry-run
homelab host reboot first --dry-run
homelab host shutdown first --dry-run
```

Review the observed impact. Use the same command without `--dry-run` to
confirm interactively or replace that flag with `--confirm TOKEN` from the
preview within 15 minutes. A VM stop requests a graceful shutdown. A host
shutdown can force off unresponsive guests. There is no generic `--yes`
for power. A dispatch receipt means GitHub accepted a request. Follow the
returned run URL and check the actual state before retrying.

```sh
homelab backup list --vm delphi
homelab backup history
homelab backup restore delphi --to second
```

The Worker keeps the latest 512 private backup, retirement and restore
events. `backup list` and the restore picker include the final backup of a
retired VM and label it. Reported points may have been pruned. PBS verifies availability
during recovery. For a lost source use the numeric VM ID, original
`--source` namespace and exact `--snapshot`. Use `--dry-run` to preview
or `--prepare` to save a private request for one hour. The owner reviews
and dispatches with `homelab backup approve REQUEST_ID`. Only a random ID
goes to the public workflow. The [restore flow](../backups/vm/README.md)
leaves the copy stopped and disconnected. Confirm the private history
reports `isolated` before using it. `refused` means the host stopped before
creating a VM, for example because it is too full. Each request works once, so
ask again after fixing the cause.

```sh
homelab staging start --minutes 30
homelab staging status
homelab staging stop
```

[Staging](staging.md) is an owner-dispatched backup rehearsal. Check the
workflow summary for the actual session window and verify cleanup after
expiry or cancellation. Use `--run ID` to select a particular active run.

## Agent access

Use a private process with secrets injected by your credential manager.
Do not put values in Git, command arguments, logs or a chat. Select the
smallest set needed. An injected credential requires `HOMELAB_DOMAIN`,
and disables fallback to owner vault credentials for operational reads.

| Variable | Purpose |
| --- | --- |
| `HOMELAB_DOMAIN` | Explicit trusted domain such as `example.org`. |
| `HOMELAB_REPO` | GitHub `owner/repository` override when `--repo` is omitted (takes precedence over `~/.config/homelab/repository.json` and any local checkout). |
| `HOMELAB_OPERATIONS_TOKEN` | Worker operations credential. The older `OPERATIONS_TOKEN` name also works. It reads monitoring, verified connection details and history, can change alert email and can prepare inert restore requests. |
| `HOMELAB_PVE_READERS` | JSON map from `host:generation` keys such as `first:g2` to the matching `homelab-agent@pve!g2` token value. Supply only necessary hosts and use `--host` to limit reads. |
| `HOMELAB_PDM_READER` | Token value for `operations@pdm!agent`, used by `--live`. |

The Worker supplies the CA and tailnet address only for a verified host
at the configured generation. No deployment token is needed. GitHub
dispatches still require the signed-in repository owner, the correct
domain and enabled workflow switches. A process sharing the owner's
GitHub session has that owner's authority. Keep agent access separate
when you want the owner to perform the final approval.

```sh
homelab health --json
homelab host capacity --json
homelab vm list --host first --json
homelab backup history --json
```

`--json` writes a single result with `ok`, `command` and `data`, or an
`error` containing `code` and `message`. A failed health or doctor check
returns `ok: false` with diagnostic `data`. Doctor's `data.diagnostics` and
guided setup errors can include `resolution`, `effect` and `retry`. Explain
those to the owner before following a suggestion that needs approval.

`--json` and `--no-input` disable CLI prompts. To preview after the owner
has approved **both** read steps together, an agent can run
`homelab init --dry-run --allow-providers --allow-vaults --json`. With only
provider approval, omit `--allow-vaults`. The command stops before 1Password
and reports what it would read. These flags apply to one invocation and
never approve writes. `--yes` for rotation cannot approve reads. The flags
record the caller's intent and cannot prove who gave consent.

| Exit | Meaning |
| --- | --- |
| 0 | Command completed or workflow dispatched. |
| 1 | Provider, verification or local operation failed. |
| 2 | Invalid arguments. |
| 3 | Interactive input required. |
| 4 | Health or prerequisite check needs attention. |
| 130 | User cancelled a prompt. |

## Shell completion

Load the script for your shell. To persist it, put the matching line in
your shell profile after completion has been enabled.

| Shell | Command |
| --- | --- |
| Bash | `source <(homelab completion bash)` |
| Zsh | `source <(homelab completion zsh)` |
| Fish | `homelab completion fish \| source` |
| PowerShell | `homelab completion powershell \| Out-String \| Invoke-Expression` |

## Development and releases

From `cli/`, run `npm ci --ignore-scripts` and `npm run check` to compile
TypeScript, bundle the UI and policy libraries (`@clack/prompts`, `picocolors`,
`cli-table3` and `jsonc-parser`) into `dist/vendor/ui.mjs` and run the account-free tests.
Use `node dist/main.mjs --help` or `npm run bundle`.
See [offline onboarding tests](../cli/test/README.md) for the release
rehearsal, provider schema updates and the limits of simulated accounts.
The [credential check workflow](../.github/workflows/credentials.yml) installs
from the committed `cli/package-lock.json` with `npm ci --ignore-scripts`
before loading any environment secrets.
The [release workflow](../.github/workflows/cli.yml)
runs the install and update tests on Ubuntu and Windows. A version
change in `cli/package.json` merged to upstream `main` publishes the tested
archive as `homelab-vX.Y.Z`. Non-version edits to `cli/package.json` do not
republish an existing tag. Keep the lockfile in sync with the manifest.
A manual run on upstream `main` can retry publication. Published assets
are never overwritten. Forks can test changes without publishing a release.
