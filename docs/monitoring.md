# Lab notifications

The enrollment Worker keeps the last report from each host, current incidents
and the latest 100 transitions. Its Durable Object preserves these through
redeployments and enrollment imports. Only the operations token can read this
history and switch email on or off. The token cannot open enrollment, read the
enrollment ledger or report a successful backup.

An alert identifies the affected service. For the underlying failure,
use [`homelab logs --lab`](diagnostics.md) with the owner's approval.
The separate error history can include the systemd invocation ID for
the local journal. A failed host collection leaves the last successful
report time unchanged.

Monitoring is opt-in. Before enabling it, verify a destination address and a
sending domain in [Cloudflare Email Service](https://developers.cloudflare.com/email-service/get-started/send-emails/).
Use a unique random operations token in the dedicated vault's `monitoring`
Login and put the verified destination in its `email` field. `homelab init`
saves both. Then run [`homelab feature enable monitoring`](cli.md#turn-on-features),
which sets the repository variable `LAB_MONITORING` to `true` and runs Deploy.
Alert emails start muted. Run `homelab alerts resume` to turn them on. The Worker
takes the sending domain from `config/domain` or its normal deployment override.
Disposable enrollment trials never load these credentials.

The same deployment installs a systemd timer and tests a report before marking
each host verified. A host has only a report token for its own generation.
Check its log with `journalctl -u homelab-report`. Set `LAB_MONITORING` explicitly
to `false` and run a full Deploy to remove the timers and host credentials.
Use the email switch below to mute mail while keeping the checks running.

Each report contains the fullest local store, the highest thin metadata usage,
the counts of failed and unknown disk health readings, and the pending package
and security update counts. On these Debian hosts and appliances the collector
checks the configured security feed, its main package index for this architecture
and the signed metadata's validity deadline. A missing, untrusted or expired
security feed gives unknown counts even if another repository just refreshed.
No packages are installed by this check. An unknown package count raises an
incident until a current result arrives. A host report cannot mark a backup
successful. The status page and the monitor both use the separate authenticated
backup callback. The host sends a result for the complete VM backup pass.
An error preserves the previous success. A missing success for 30 hours
triggers an overdue alert on hosts with a backup requirement.

Each host checks only the platform VMs assigned to it by Terraform. It checks
the current VM name and tags before passing a read-only probe through the QEMU
guest agent. The guest receives no report credential. A stopped VM, an
unavailable agent or a failed check that lasts 15 minutes raises a separate
incident, such as `first/backup/offline`. Setup and a planned reboot stay quiet. The host can still report on itself and the other VM.
The check never starts a stopped guest.

The probe checks the native dashboard page, daily renewal timer and package
counts. When private URLs are enabled it also checks the local certificate
against the expected hostname and trusted roots, Tailscale connectivity and
the port 443 forward. A certificate with fewer than 14 days left raises an
alert. The probe checks the identity service and backup bridge when enabled.
These are local checks. A client still needs working DNS and permission to
reach the service. The monthly issue reports only an aggregate update status.
A missing or unready appliance makes that status unknown. Personal VM
packages and services stay outside the check.
After upgrading the collector, run a full Deploy to install the package
reporting dependency in existing platform VMs.

When VM backups are enabled, `<host>/backup/verify` and `<host>/backup/gc`
track weekly verification and garbage collection. An alert opens on failure,
a warning, unreadable state, a run lasting 24 hours or eight days without
success. The first run has the same eight-day window. A retry in progress
keeps the incident open. A successful nightly backup cannot clear it.

The Saturday job checks new snapshots across all host namespaces.
After 21 days, a successful verification becomes eligible for another
check on the next weekly pass. Budget for reads of retained data, including
downloads when chunks have left the cache. See the
[PBS verification guidance](https://pbs.proxmox.com/docs/maintenance.html#verification).

Inspect the job in the backup dashboard, correct the problem and rerun that
job. Check the next report in `/alerts`. The probe reads the two local PBS
4.2 scheduler records in `/var/lib/proxmox-backup/jobstates`. Only the status
values leave the VM. Check the format on PBS upgrades. Verification can
read from cache, so keep testing recovery from an empty cache as well.

Email starts muted. From your trusted lab checkout, check the Worker
with the [CLI](cli.md). Use `health --live` to also check the PDM inventory
and each verified remote over the tailnet. For an agent use
[scoped access](cli.md#agent-access). The CLI checks the setting after each change.

```sh
homelab status
homelab health --live
homelab alerts list
homelab alerts resume
```

Use `homelab alerts mute` to pause email. Reports and history keep updating. Every five
minutes the Worker compares open incidents with the last successful email.
It sends one summary for changed conditions, retries failed delivery and
reconciles still-open incidents and recoveries on resume. An outage that starts
and clears between checks is visible in history. A missing report for 15
minutes, a required backup older than 30 hours and a missed monthly review
after 35 days are separate conditions. An enrollment-time Tailscale expiry
within 14 days is a warning. Deployment outcomes link to the Actions run.
Email contains incident names and links, never VM settings, tokens or logs.

The Worker checks its own GitHub dispatch credential every seven days,
independently of Git activity. GitHub records an `Enrollment dispatch check`
with all Deploy jobs skipped. A failed check raises `dispatch/failed` and
retries every six hours. Publishing a replacement credential forces a new
check at the next monitor tick. This checks dispatch access independently
of GitHub's maintenance schedule. A missed monthly review still alerts.
When GitHub returns a
[token expiration date](https://github.blog/changelog/2021-07-26-expiration-options-for-personal-access-tokens/),
the monitor warns within 14 days of that date. Missing dates remain unknown.
Look at `jobs.dispatch` in `/alerts` for the last check and last success.
The [installer procedure](operations.md) covers repairs and checks the token
again before each erase prompt. A successful check proves dispatch access at
that moment. The later deployment still needs a runner and working providers.

Unverified enrollments that remain in progress for 15 minutes raise an
enrollment incident. The monitor preserves earlier incidents through a reinstall
until the new generation verifies. Removing a host retires its incidents silently.
The deployment outcome comes from a separate Actions job, so a setup failure can
also be reported. Loss of access to the vault, GitHub or Cloudflare can prevent
delivery. Check the run itself if the last event has not advanced.

At five hosts on a five-minute interval, normal traffic is 1,440 reports and
288 scheduled checks per day, before operator reads and other Worker traffic.
The [Durable Objects free allowance](https://developers.cloudflare.com/durable-objects/platform/pricing/)
includes 100,000 requests and 100,000 rows written per day. Check total
account usage before raising the frequency. The Workers Free plan requires
verified recipients. [Email to those addresses](https://developers.cloudflare.com/email-service/platform/pricing/)
is free.
