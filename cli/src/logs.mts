import { commandId, latestLog } from './diagnostics.mts'
import { reviewReads } from './doctor.mts'
import { GitHub } from './github.mts'
import { requireTarget } from './repository.mts'
import { check, domainPattern, IO, isId, repoPattern, safe, Stop, usage, type Data } from './io.mts'
import { Lab } from './lab.mts'
import { cf, identifier } from './setup/cloudflare.mts'
import type { Result } from './output.mts'

function render(entry: Data) {
  const { at, event, action, message, ...rest } = entry
  const metadata = Object.entries(rest).filter(([, value]) => value !== '').map(([key, value]) =>
    key + '=' + String(value)).join('  ')
  return safe([at, event, action, metadata, message && '\n  ' + String(message).replaceAll('\n', '\n  ')].filter(Boolean).join('  '))
}

// Match the signed-in Cloudflare profile to the owner's GitHub lab. Do not
// fetch an R2 token from a vault or allow the caller to supply object keys.
async function objects(gh: GitHub, attempt: string, files: Data[], unavailable: (scope: string, error: unknown) => void) {
  const io = gh.io
  check(!process.env.HOMELAB_OPERATIONS_TOKEN && !process.env.OPERATIONS_TOKEN &&
    !process.env.HOMELAB_PVE_READERS && !process.env.HOMELAB_PDM_READER, 'Owner R2 logs are unavailable in scoped mode.')
  const domain = (await gh.owner()).variables.LAB_DOMAIN
  check(domainPattern.test(domain), 'Check LAB_DOMAIN in this repository.')
  const variables = Object.fromEntries((await gh.list('environments/production/variables', 'variables')).map(v => [v.name, v.value]))
  const account = variables.CLOUDFLARE_ACCOUNT_ID
  const zones = await cf(io, ['zones', 'list', '--name', domain])
  check(identifier.test(account) && identifier.test(variables.CLOUDFLARE_ZONE_ID) && zones?.length === 1 &&
    zones[0].name === domain && zones[0].id === variables.CLOUDFLARE_ZONE_ID && zones[0].account?.id === account,
    'Cloudflare zone or account differs from the production environment. Check cf auth whoami.')
  const sources = [
    ['homelab-recovery', 'diagnostics/' + attempt + '/',
      /^(?:(?:deploy|nodes|enrollment)\.log|trial-events\.json|gen-[12]-(?:installer|prepare|register|download|install|network|connect|confirm)-\d{1,3}\.json)$/],
    ['homelab-state', 'diagnostics/jobs/' + attempt + '/', /^[\w.-]+\.json$/],
    ['homelab-state', 'diagnostics/capacity/' + attempt, /^$/],
  ] as const
  for (const [bucket, prefix, allowed] of sources) {
    try {
      const rows = await cf(io, ['r2', 'objects', 'list', '--bucket-name', bucket, '--prefix', prefix, '--per-page', '100'], account)
      check(Array.isArray(rows), 'Invalid diagnostic listing in ' + bucket + '.')
      if (rows.length >= 100) unavailable(bucket + '/' + prefix, new Stop('The diagnostic listing may be incomplete.'))
      for (const { key } of rows) {
        // Prefix matches can include attempts 10 and 11 for a lookup of 1.
        if (typeof key !== 'string' || !key.startsWith(prefix) || !allowed.test(key.slice(prefix.length))) continue
        try {
          const content = await io.run('cf', ['r2', 'objects', 'get', key, '--bucket-name', bucket], {
            activity: 'Reading private ' + bucket + ' log...', env: { CLOUDFLARE_ACCOUNT_ID: account },
            reason: 'Cloudflare could not read ' + bucket + '/' + key + '.',
          })
          files.push({ bucket, key, content: io.diagnostics.clean(content) })
        } catch (error) { unavailable(bucket + '/' + key, error) }
      }
    } catch (error) { unavailable(bucket + '/' + prefix, error) }
  }
}

export async function logs(io: IO, args: Data): Promise<Result> {
  usage(args.run || !(args.r2 || args.attempt), 'Supply --run ID with --r2 or --attempt.')
  usage(!args.attempt || /^[1-9]\d{0,7}$/.test(args.attempt), 'Use a positive number for --attempt.')
  usage(!args.command || commandId.test(args.command), 'Use the 12-character command ID from a log or workflow run.')
  usage(!args.command || !args.run || args.lab, 'Add --lab to use --command with --run.')
  if (!args.run && !args.lab) {
    const local = latestLog(undefined, args.command)
    check(local || !args.command, 'No local log for command ' + args.command + '. Add --lab to search the private lab history.')
    if (!local) return { data: { events: [] }, text: 'No local logs yet.' }
    return { data: local, text: [local.path, ...(local.unfinished ? ['This command did not finish.'] : []), ...local.events.map(render), ...(local.issues ?? [])].join('\n'),
      exit: local.issues ? 1 : 0 }
  }
  usage(!args.repo || repoPattern.test(args.repo), 'Use owner/repository for --repo.')
  const id = Number(args.run)
  usage(!args.run || (isId(id) && String(id) === args.run), 'Use a numeric GitHub run ID.')
  const command = ['homelab logs', args.run && '--run ' + id, args.attempt && '--attempt ' + args.attempt,
    args.lab && '--lab', args.command && '--command ' + args.command, args.r2 && '--r2',
    args.repo && '--repo ' + args.repo].filter(Boolean).join(' ')
  await reviewReads(io, 'providers', 'Read the GitHub ' + (args.run ? 'workflow, job results and logs from failed steps.' : 'lab settings.') +
    (args.r2 ? '\nConfirm the owner and zone, then use your signed-in Cloudflare CLI to read this attempt’s private R2 logs.' : ''),
    args['allow-providers'], command)
  const data: Data = {}
  const gh = args.run ? new GitHub(io, await requireTarget(io, args.repo)) : undefined
  const lines: string[] = []
  const issues: string[] = []
  function unavailable(source: string, error: unknown) {
    if (error instanceof Stop && ['cancelled', 'input_required'].includes(error.code)) throw error
    const message = source + '  ' + io.diagnostics.capture(source, error)
    issues.push(message)
    lines.push(message)
  }
  if (gh) {
    try {
      const path = 'actions/runs/' + id
      const run = await gh.api(path + (args.attempt ? '/attempts/' + args.attempt : ''))
      check(run.id === id && isId(run.run_attempt) && (!args.attempt || String(run.run_attempt) === args.attempt),
        'GitHub returned a different run or an invalid attempt.')
      const status = run.conclusion || run.status
      lines.push(gh.url(id), safe(run.name + ' · ' + status + ' · attempt ' + run.run_attempt))
      data.run = { id, url: gh.url(id), attempt: run.run_attempt, workflow: run.name, status }
      try {
        const jobs = await gh.list(path + '/attempts/' + run.run_attempt + '/jobs', 'jobs')
        data.run.jobs = jobs.map(job => ({
          name: job.name, status: job.conclusion || job.status,
          failed: (job.steps ?? []).filter((s: Data) => s.conclusion && !['success', 'skipped'].includes(s.conclusion))
            .map((s: Data) => s.name),
        }))
        for (const job of data.run.jobs) lines.push(safe([job.status, job.name, ...job.failed].join('  ')))
      } catch (error) { unavailable('GitHub jobs', error) }
      if (run.conclusion && !['success', 'skipped', 'neutral'].includes(run.conclusion)) {
        data.run.log = await gh.failedLog(id, run.run_attempt)
        lines.push(data.run.log || 'GitHub returned no failed-step log for this attempt.')
      }
    } catch (error) { unavailable('GitHub Actions', error) }
  }
  if (args.r2 && gh) {
    try {
      const attempt = data.run?.attempt ?? args.attempt
      check(attempt, 'Could not identify the latest attempt. Supply --attempt N with --r2.')
      const files: Data[] = data.files = []
      await objects(gh, id + '-' + attempt, files, unavailable)
      for (const file of files) lines.push(file.bucket + '/' + file.key, file.content)
      if (!files.length && !issues.length) lines.push('No private R2 files for this workflow attempt.')
    } catch (error) { unavailable('R2 logs', error) }
  }
  if (args.lab) {
    try {
      const lab = await Lab.open(io, args.repo)
      await reviewReads(io, 'vaults', 'Verify the lab binding in 1Password and use the deployment login to read private errors.',
        args['allow-vaults'], command + ' --allow-providers')
      const response = await (await lab.enrollmentClient()).diagnostics()
      check(Array.isArray(response?.events), 'The enrollment service returned an invalid diagnostic history.')
      const attempt = data.run?.attempt ?? args.attempt
      const events = response.events.filter((entry: Data) => (!args.command || entry.command === args.command) && (!args.run || (String(entry.run) === args.run &&
        (!entry.attempt || !attempt || String(entry.attempt) === String(attempt)))))
      data.events = events
      lines.push(...events.map(render))
      if (!events.length) lines.push('No matching errors in the private lab history.')
    } catch (error) { unavailable('Lab history', error) }
  }
  if (issues.length) data.issues = issues
  return { data, text: lines.join('\n'), exit: issues.length ? 1 : 0 }
}
