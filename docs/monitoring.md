# Lab notifications

The enrollment Worker keeps the last report from each host, current incidents
and the latest 100 transitions. Its Durable Object preserves these through
redeployments and enrollment imports. Only the operations token can read this
history and switch email on or off. The token cannot open enrollment, read the
enrollment ledger or report a successful backup.

Monitoring is opt-in. Before enabling it, verify a destination address and a
sending domain in [Cloudflare Email Service](https://developers.cloudflare.com/email-service/get-started/send-emails/).
Use a unique random operations token in the dedicated vault's `monitoring`
Login and put the verified destination in its `email` field. Set the repository
variable `LAB_MONITORING` to `true` and run Deploy manually on main. The Worker
takes the sending domain from `config/domain` or its normal deployment override.
Disposable enrollment trials never load these credentials.

The same deployment installs a systemd timer and tests a report before marking
each host verified. A host has only a report token for its own generation.
Check its log with `journalctl -u homelab-report`. Set `LAB_MONITORING` explicitly
to `false` and run a full Deploy to remove the timers and host credentials.
Use the email switch below to mute mail while keeping the checks running.

Each report contains the fullest local store, the highest thin metadata usage,
the counts of failed and unknown disk health readings, and the pending package
and security update counts. Stale or absent package lists give null counts.
No packages are installed by this check. When VM backup reporting is configured,
`/var/lib/homelab/backup.json` supplies `lastBackup` in UTC milliseconds and a
boolean `failed` for the latest attempt. A previous success must survive a failure.

Email starts muted. Use the operations credential only on the private client.
From the repository root with `OPERATIONS_TOKEN` loaded, inspect alerts and
confirm the new setting with a second read.

```bash
url="https://enroll.${DOMAIN:-$(<config/domain)}/alerts"
alerts() {
  printf 'Authorization: Bearer %s\n' "${OPERATIONS_TOKEN:?}" |
    curl -fsS -H @- "$url" "$@"
}
alerts | jq
alerts -X PUT --data '{"enabled":true}' | jq -e '.enabled'
alerts | jq -e '.enabled'
```

To mute, send `{"enabled":false}`. Reports and history keep updating. Every five
minutes the Worker compares open incidents with the last successful email.
It sends one summary for changed conditions, retries failed delivery and
reconciles still-open incidents and recoveries on resume. An outage that starts
and clears between checks is visible in history. A missing report for 15
minutes, a required backup older than 30 hours and a missed monthly review
after 35 days are separate conditions. An enrollment-time Tailscale expiry
within 14 days is a warning. Deployment outcomes link to the Actions run.
Email contains incident names and links, never VM settings, tokens or logs.

At five hosts on a five-minute interval, normal traffic is 1,440 reports and
288 scheduled checks per day, before operator reads and other Worker traffic.
Review [Durable Object usage](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [verified destination rules](https://developers.cloudflare.com/changelog/post/2026-11-24-email-sending-workers-free/)
before adding recipients or raising the frequency.
