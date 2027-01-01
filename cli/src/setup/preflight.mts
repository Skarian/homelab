import { setTimeout as delay } from 'node:timers/promises'
import { check, decode, hex, sha256, Stop, type Data } from '../io.mts'
import { Environment, Failed } from '../github.mts'
import { Journal, metadata, stable } from '../vault.mts'
import type { Result } from '../output.mts'
import { cf } from './cloudflare.mts'
import { checkRecovery } from './access.mts'
import { firstHost } from './host.mts'
import { launchCopy } from './launch-copy.mts'
import { preflightCopy as copy } from './preflight-copy.mts'

type Step = { name: string, label: string, jobs: string[], inputs?: Record<string, string> }

// Older setups created the trial tunnel in the dashboard. Only offer to
// adopt a single, dedicated, remote tunnel serving the same synthetic route.
// The trusted runner repeats the route checks immediately before any write.
async function trialRoute(journal: Journal, env: Environment, domain: string) {
  const io = env.github.io
  const host = 'trial.' + domain
  const zone = env.get('CLOUDFLARE_ZONE_ID'), account = env.get('CLOUDFLARE_ACCOUNT_ID')
  const variable = 'CLOUDFLARE_TUNNEL_IDS'
  const raw = env.get(variable)
  const pins = decode(raw || '{}', 'Check the Cloudflare tunnel IDs in the production environment.')
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
  check(pins && typeof pins === 'object' && !Array.isArray(pins) &&
    Object.values(pins).every(value => typeof value === 'string' && uuid.test(value)) &&
    new Set(Object.values(pins)).size === Object.keys(pins).length, 'Check the pinned Cloudflare tunnel IDs.')
  const records = await cf(io, ['dns', 'records', 'list', '--zone', zone, '--name-exact', host])
  const routes = records.filter((r: Data) => ['A', 'AAAA', 'CNAME'].includes(r.type))
  const route = routes[0]
  if (!route) return { description: copy.tunnel(host) }
  const id = route.content?.split('.')[0]
  check(routes.length === 1 && route.type === 'CNAME' && route.name === host && uuid.test(id) &&
    route.content === id + '.cfargotunnel.com' && (!route.comment || route.comment === 'homelab-tunnel-trial') &&
    (!pins.trial || pins.trial === id), 'Another DNS route uses ' + host + '. Check its owner in Cloudflare before preflight.')
  if (route.comment || pins.trial) return { description: copy.tunnel(host) }
  check(!Object.values(pins).includes(id), 'A different lab service already uses the trial tunnel.')
  const reply = await io.request('api.cloudflare.com', '/client/v4/accounts/' + account + '/cfd_tunnel/' + id + '/configurations',
    { bearer: journal.vault.get('cloudflare', 'tunnels-token'), reason: 'Could not verify the existing trial tunnel.' })
  const actual = reply.result?.config
  const expected = { ingress: [
    { hostname: host, path: '^/$', service: 'http://127.0.0.1:8080' }, { service: 'http_status:404' },
  ] }
  const normalized = JSON.stringify(actual, (key, value) =>
    key === 'originRequest' && stable(value) === '{}' ||
    key === 'warp-routing' && stable(value) === '{"enabled":false}' ? undefined : value)
  check(reply.success && reply.result?.tunnel_id === id && normalized &&
    stable(JSON.parse(normalized), true) === stable(expected, true),
    'The existing tunnel for ' + host + ' has other settings or routes. Review it before adopting it.')
  const description = `Adopt the existing trial tunnel ${id} for ${host}. Save its ID in GitHub and mark its DNS record as managed.`
  return { description, adopt: async () => {
    await env.load()
    check(env.get(variable) === raw, 'The Cloudflare tunnel list changed. Review preflight again.')
    await env.setVariable(variable, stable({ ...pins, trial: id }))
  } }
}

function recipe(journal: Journal, env: Environment, domain: string) {
  const gh = env.github
  const { vault, state } = journal
  const prior = state.checks?.production
  const proof = decode(vault.get(metadata, 'homelab-check'), 'Run homelab init to verify the production credentials.')
  check(prior?.passed && /^[a-f0-9]{32}$/.test(prior.ticket) && proof.ticket === prior.ticket &&
    proof.recovery === env.get('RECOVERY_VAULT_ID') &&
    Object.entries(proof.items).every(([name, item]) => stable(item) === stable([vault.items[name]?.id, vault.items[name]?.version])),
    'Credentials changed or setup has not finished. Run homelab init to verify them first.')
  const steps: Step[] = [
    { name: 'credentials', label: 'Credential check', jobs: ['verify'], inputs: { target: 'production', ticket: prior.ticket } },
    { name: 'preflight', label: 'Enrollment preflight', jobs: ['verify', 'recovery'], inputs: { check_recovery: 'true' } },
    // The previous workflow uses the saved enrollment token to dispatch this one.
    { name: 'enrollment', label: 'Enrollment ISO', jobs: ['worker', 'distribution', 'iso'] },
    { name: 'deploy', label: 'Live trial', jobs: ['deploy (deploy)', 'public-tunnel', 'cleanup'], inputs: { live_test: 'true' } },
    { name: 'backup-test', label: 'Backup rehearsal', jobs: ['local', 'drive'], inputs: { native: 'true', drive: 'true' } },
  ]
  const head = async () => {
    const { sha } = await gh.api('commits/main')
    check(typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha), 'GitHub did not identify the current main commit.')
    return sha
  }
  const binding = (revision: string) => {
    const { LAB_ENABLED: _, ...settings } = gh.variables
    return sha256(stable([gh.repo, domain, revision, prior.ticket, settings, env.variables, env.secrets], true))
  }
  return { head, steps, binding }
}

// Activation can read existing runs, never submit a missing rehearsal.
export async function verifiedPreflight(journal: Journal, env: Environment, domain: string) {
  const gh = env.github
  const { head, steps, binding } = recipe(journal, env, domain)
  const revision = await head()
  const batch = journal.state.preflight
  check(batch?.binding === binding(revision),
    `Run homelab preflight --repo ${gh.repo} on the current main commit with these credentials before activating the lab.`)
  for (const { name, label, inputs, jobs } of steps) {
    const attempt = batch.attempts?.[inputs ? name : 'preflight']
    check(/^[0-9a-f]{24}$/.test(attempt), `Run homelab preflight --repo ${gh.repo} to finish the missing checks.`)
    const title = label + ' ' + attempt
    const run = await gh.findDispatch(name, title)
    check(run, 'Could not find ' + label + ' for this lab. ' + copy.resume(gh.repo))
    await gh.wait(run, name, title, { revision, jobs, label, completedOnly: true })
  }
  async function recheck() {
    await gh.owner()
    await env.load()
    check(!env.policyMissing && !Object.hasOwn(env.variables, 'LAB_ENABLED') &&
      binding(await head()) === batch.binding, `GitHub settings or main changed. Run homelab preflight --repo ${gh.repo} again.`)
  }
  return { revision, binding: batch.binding, recheck }
}

export async function preflight(journal: Journal, env: Environment, domain: string, preview: boolean): Promise<Result> {
  const gh = env.github, io = gh.io
  const { vault, state } = journal
  const { head, steps, binding: fingerprint } = recipe(journal, env, domain)
  const { revision, host } = await io.working('Checking the first host and workflows on main...', async () => {
    for (const name of ['preflight', 'enrollment', 'backup-test']) await gh.checkWorkflow(name)
    const revision = await head()
    return { revision, host: await firstHost(gh, revision) }
  })
  const route = await trialRoute(journal, env, domain)
  const data = { repo: gh.repo, domain, revision, host, checks: steps.map(step => step.label), trialTunnel: route.description, productionEnabled: false }
  const plan = [copy.plan(gh.repo, domain, host), route.description, '', copy.recovery].join('\n')
  if (preview) return { data, text: plan + `\n\nRun homelab preflight --repo ${gh.repo} when you are ready.` }
  io.note(plan, 'Before USB boot · ' + revision.slice(0, 8))
  await io.confirm(copy.confirm, { active: 'Yes, run checks', inactive: 'No, cancel' })
  await checkRecovery(io, env.get('RECOVERY_VAULT_ID'), vault.get('recovery', 'public-key'))
  await route.adopt?.()

  // One write before the long wait. GitHub retains all run IDs and job results.
  // An interrupted attempt is looked up by its public title, never by "latest".
  const binding = fingerprint(revision)
  if (state.preflight?.binding !== binding) {
    state.preflight = { binding, attempts: Object.fromEntries(steps.filter(s => s.inputs).map(s => [s.name, hex(12)])) }
    await journal.save()
  }
  const { attempts } = state.preflight
  const runs: Data = {}
  io.cancelHint = copy.resume(gh.repo)
  try {
    for (const [index, step] of steps.entries()) {
      const { name, label, jobs, inputs } = step
      const key = inputs ? name : 'preflight'
      const receipt = attempts?.[key]
      check(typeof receipt === 'string' && /^[0-9a-f]{24}$/.test(receipt), 'Invalid saved preflight attempt. Check the setup record.')
      const title = label + ' ' + receipt
      const id = await io.working(`[${index + 1}/${steps.length}] Finding ${label}...`, async () => {
        check(await head() === revision, 'The main branch changed during preflight. ' + copy.resume(gh.repo))
        if (inputs) return gh.dispatchOnce(state.preflight.sent ??= {}, key, () => journal.save(), name, title, { ...inputs, receipt })
        const existing = await gh.findDispatch(name, title)
        if (existing) return existing
        // Do not retry the dispatch with the local GitHub token. The point of
        // this check is to prove the enrollment token dispatched the ISO.
        for (let retry = 0; retry < 6; retry++) {
          await delay(2500)
          const child = await gh.findDispatch(name, title)
          if (child) return child
        }
        throw new Stop('Could not find the installer run from enrollment preflight. ' + copy.resume(gh.repo))
      })
      runs[name] = gh.url(id)
      try {
        await gh.wait(id, name, title, { revision, jobs, label })
      } catch (error) {
        if (error instanceof Failed) {
          // Only a confirmed failed run gets a new attempt. If either part of
          // enrollment fails, rerun the parent to generate another ISO receipt.
          io.diagnostics.capture('Preflight ' + label, error)
          attempts[key] = hex(12)
          delete state.preflight.sent?.[key]
          await journal.save()
        }
        throw error
      }
    }
    check(await head() === revision, 'The main branch changed during preflight. ' + copy.resume(gh.repo))
  } finally { io.cancelHint = undefined }
  return { data: { ...data, runs, verified: true }, text: copy.passed + '\nVerified main at ' + revision + '\n' + launchCopy.beforeActivation(gh.repo) }
}
