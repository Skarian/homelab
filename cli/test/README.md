# Offline onboarding tests

Run `npm ci --ignore-scripts` and `npm run check` in `cli/`. The standard
suite runs with synthetic accounts and temporary checkouts. It includes
new and partially configured labs, optional staging, lost replies after
each setup write, declined 1Password access, malformed success replies,
permission errors, recovery and an unchanged second run.

## What the release workflow checks

The [CLI workflow](../../.github/workflows/cli.yml) installs the provider
tools on disposable runners. The tests use empty profiles, generated keys
and local services. Leave production secrets and personal profiles out of
these jobs.

| Test | What runs | Where the simulation starts |
| --- | --- | --- |
| `first-run.mjs` | 1Password CLI and OpenSSH on Ubuntu and Windows. Batch reads of an existing vault and a new one, plus deployment references. | A loopback Connect server supplies items. Account and vault administration, writes and desktop unlocks are simulated. |
| `provider-tools.mjs` | Cloudflare CLI parses arguments and builds HTTP requests. rclone completes an OAuth redirect and exchanges a code. | Node denies network access to the Cloudflare CLI and replaces fetch. Local handlers act as the browser and Google. |
| `worker.mjs` | The enrollment Worker, SQLite Durable Object and R2 in Cloudflare Miniflare. AWS CLI lists a seeded state object and fails with a bad key. | Setup produces synthetic vault items. The test reads the deployment workflow's field references. Worker requests go to local GitHub and Tailscale handlers. |
| `rehearsal/run.sh` | The installed release runs doctor, preview, interactive setup, resume, status, preflight and activation. Real Git, gh, Tailscale CLI, op item reads, ssh-keygen and rclone run in a Linux container with only loopback networking. | Local HTTPS endpoints, Tailscale daemon socket and Connect reads. Simulated Cloudflare commands, vault writes, browser actions and workflow results. |

The terminal rehearsal injects a dashboard credential rejection after earlier
writes, checks the reason and request ID on screen and in the private log,
then resumes in another process. It checks for leaked fixture secrets,
duplicate grants and unexpected writes. The rejection is synthetic.
The rehearsal also tests saving and rereading a commented Tailscale policy,
local OpenSSH key generation and unlock, Google download detection and
repeat activation with no duplicate dispatch. Separate tests exercise
a concurrent policy change, validation failures returned with HTTP 200,
lost GitHub responses and the public host proposal against simulated
provider APIs. The tests never start real deployments or open enrollment.

A green run still leaves live account permissions, real OAuth consent,
desktop unlock frequency, provider-side policy and quota enforcement,
and the hosted Actions handoff for separate acceptance with the owner.

## Updating API checks

`contracts/requests.json` contains the request rules used here from the
[GitHub](https://github.com/github/rest-api-description),
[Cloudflare](https://github.com/cloudflare/api-schemas) and
[Tailscale](https://api.tailscale.com/api/v2?outputOpenapiSchema=true)
OpenAPI descriptions and the [Drive discovery document](https://www.googleapis.com/discovery/v1/apis/drive/v3/rest).
Each entry records the source URL and SHA-256 of the full input.
The test runner reads only this snapshot and the two workflow declarations.

From `cli/`, run `node test/contracts/refresh.mjs` to refresh from those
public URLs. A directory argument instead reads saved inputs called
`github`, `cloudflare`, `tailscale` and `drive`. Review the diff and run
`npm run check`. When adding an endpoint, update the selection in
`refresh.mjs` and add an invalid example in `contracts.test.mjs`.

The extractor covers the request shapes used by onboarding, including
the A-record variant for staging and selected Drive fields.
`check.mjs` adds lab-specific restrictions, the provider rules expressed
in prose, OAuth forms and the actual Actions inputs. Unknown endpoints and
unrecognized fields fail the tests. Responses come from fixtures, so a
schema check alone cannot prove that a provider will accept a request.
