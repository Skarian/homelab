# Finding the cause of a failure

Start on the computer that ran the command. In a private terminal, run
`homelab logs`. It reads the latest command that failed or never finished,
otherwise the latest command, without opening a vault or contacting a
provider. A CLI that predates this feature cannot recover a
response it discarded.

Look for the **first failed operation**. A successful device check means
Tailscale recognized the key and device. The next request might read the
tailnet policy, inspect an existing credential or create an OAuth client.
The operation, HTTP status, provider message and request ID distinguish them.
A reminder to revoke a temporary key is a cleanup instruction. It does not
explain why the request failed.

A later error can matter too. A failed cleanup, interrupted upload, or
unconfirmed dispatch can leave a resource behind. Check the named service or
workflow before repeating a write. Reading logs never retries a deployment,
rotates credentials or claims a restore.

## Pick the source

Use the run number from the Actions URL, for example `12345` from
`…/actions/runs/12345`. These commands run from a trusted checkout. You can
also supply `--repo owner/repository` for remote reads.

| What failed | Command | What it reads |
| --- | --- | --- |
| Local setup, doctor or another CLI command | `homelab logs` | Latest failed or unfinished command and the operations leading up to it |
| One particular command | `homelab logs --command 3f9a0c51be27` | That command's local log. Add `--lab` for the Worker's entries about it |
| A workflow | `homelab logs --run 12345` | Workflow, jobs, failed steps and their available output using your GitHub login |
| Enrollment, scheduled checks or native host services | `homelab logs --lab` | Recent private errors held by the enrollment Worker |
| A protected workflow | `homelab logs --run 12345 --lab --r2` | GitHub results, matching Worker events and private Cloudflare R2 files |
| A previous attempt of a rerun | `homelab logs --run 12345 --attempt 1 --r2` | That attempt's GitHub results and R2 files |

The default is the latest workflow attempt. Host and installer events can
precede the workflow and have no run ID. Use `--lab` alone to find these by
time, host, generation or the reference printed at the failure. A successful
log read can describe a failed workflow. If a source is unavailable the
command keeps the results it could read and reports the gap.

**Account access.** Remote reads ask before using the signed-in provider
tools. `--r2` checks the owner's GitHub lab settings and the Cloudflare zone
and account before reading the named run's diagnostic objects with `cf`.
`--lab` separately asks to verify the private setup receipt and read the
deployment login from 1Password. That credential has deployment privileges.
The command uses it for a read-only request to `GET /diagnostics`. Scoped
operations and Proxmox reader credentials cannot read the private history.
A new lab may have no Worker yet. Use the local log and the Actions run first.

For an agent, review the sources with the owner before using
`--allow-providers` or `--allow-vaults`. Add `--json` for a single result.
Keep private logs on the owner's computer. Share only the reviewed operation,
timestamp, status, reference and necessary lines. Hostnames, account details,
storage layout and provider messages can be sensitive even after redaction.

## Where the evidence lives

- **CLI.** Every command writes a private JSON Lines file as it runs, apart
  from help, shell completion and a plain `homelab logs`. A `finish` line
  holds the exit code. A log without one means the command crashed, was
  killed or is still running. Usage mistakes, missing input and
  cancellations appear as `stopped`, not as failures. Questions are recorded
  by their text only, never the answer. Each line has a UTC timestamp. Look for the CLI version, last
  completed stage, provider or executable, response status, request ID,
  retry interval, exit code, signal, timing and underlying error where
  available. After a failure the terminal prints the file path and JSON output
  includes a top-level `diagnostics` object.
- **Command ID.** The 12 characters at the end of a log's filename identify
  one command. The CLI sends them to your own Worker and to the workflows it
  starts, and to no other service. Worker errors caused by that command carry
  the same `command` value.
- **Worker.** The enrollment Durable Object keeps authenticated refusals,
  provider and dispatch errors, first-boot failures, monitoring and backup
  reports and protected job failures. Its separate history retains up to
  100 entries or 4 MiB, whichever is reached first. An entry above 2 MiB is
  marked as truncated with its original byte count and excerpts from both
  ends. A repeated host-health error is coalesced for one hour. First boot
  records changed failures and periodic repeats. The history stays out of
  enrollment exports, status pages and alert messages.
- **GitHub Actions.** The repository is public. Job output gives stages,
  source locations, statuses and references where available. Production
  jobs can send private details to the Worker after authentication. When
  authorized state access is available, early checks, failed delivery or
  large messages can use R2. Pull requests, trials and staging do not gain
  production diagnostic credentials. A failure before credentials are
  available can leave only the public step and status.
- **Proxmox.** First boot, host health, storage expansion and backup jobs
  keep local detail in the system journal. A host with no connectivity
  cannot deliver its error. The health summary omits raw guest output.
  Use the invocation ID from a report to find the corresponding journal
  entries on the verified host.

| Computer | Local CLI logs |
| --- | --- |
| macOS | `~/Library/Logs/homelab` |
| Windows | `%LOCALAPPDATA%\homelab\logs` |
| Linux | `$XDG_STATE_HOME/homelab/logs` or `~/.local/state/homelab/logs` |

An absolute `HOMELAB_LOG_DIR` overrides the directory. Keep it private and
outside Git. The CLI removes a local log only once it is over 90 days old and not
among the newest 200. R2 objects persist until removed or expired by a
storage policy.

| Bucket | Keys for one run and attempt |
| --- | --- |
| `homelab-recovery` | `diagnostics/<run>-<attempt>/` with `deploy.log`, `nodes.log`, `enrollment.log`, trial phase files and `trial-events.json` when collected |
| `homelab-state` | `diagnostics/jobs/<run>-<attempt>/<job>-<action>.json` |
| `homelab-state` | `diagnostics/capacity/<run>-<attempt>` |

On the host, use the relevant unit or replace `INVOCATION_ID` with the
32-character ID from a report.

```sh
journalctl -u homelab-enroll -b
journalctl -u homelab-storage -u homelab-report -u homelab-vm-backup -b
journalctl _SYSTEMD_INVOCATION_ID=INVOCATION_ID
```

The collectors filter credential fields, known secrets and terminal control
characters. They avoid dumping command arguments, input, entire environments,
successful provider responses and arbitrary guest output. Treat the result
as private. Some providers return only a status, and malformed JSON can
contain secret material. An interrupted process, unreachable log store,
expired GitHub logs or a killed runner can prevent complete collection.
Use the timestamp and request ID to correlate the remaining evidence.
