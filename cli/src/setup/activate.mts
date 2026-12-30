import { setTimeout as delay } from 'node:timers/promises'
import { Environment, Failed, type GitHub } from '../github.mts'
import { check, hex, safe, sha256, Stop, type Data } from '../io.mts'
import type { Result } from '../output.mts'
import { Journal } from '../vault.mts'
import { Cloudflare } from './cloudflare.mts'
import { firstHost } from './host.mts'
import { launchCopy as copy } from './launch-copy.mts'
import { verifiedPreflight } from './preflight.mts'

const statusHeaders = (token: string) => ({ Accept: 'application/json',
  Authorization: 'Basic ' + Buffer.from('lab:' + sha256(token + ':status')).toString('base64') })

// The first-install checks no longer apply once activation has finished. Report
// where the lab stands and change nothing.
async function alreadyActive(journal: Journal, gh: GitHub, domain: string): Promise<Result> {
  const status = await gh.io.request('enroll.' + domain, '/status', {
    headers: statusHeaders(journal.vault.get('deploy-token', 'password')),
    reason: 'This lab is already activated, but its enrollment service did not answer. Check the latest Deploy run on main.',
  })
  check(status?.domain === domain && Array.isArray(status.hosts), 'Unexpected enrollment service response.')
  const hosts: { name: string, state: string }[] = status.hosts.map((h: Data) => ({ name: String(h.name), state: String(h.state) }))
  return { data: { repo: gh.repo, domain, enabled: true, alreadyActive: true, open: status.open === true, hosts },
    text: safe(copy.alreadyActive(domain, status.open === true, hosts, gh.repo)) }
}

async function verifyGate(journal: Journal, domain: string, revision: string, name: string) {
  const io = journal.vault.io
  const token = journal.vault.get('deploy-token', 'password')
  const address = 'enroll.' + domain
  const reason = 'Could not check the new Worker. Run homelab activate' + io.repoFlag + ' again after DNS and TLS are ready.'
  const headers = statusHeaders(token)
  for (let retry = 0; ; retry++) {
    try {
      const status = await io.request(address, '/status', { headers, reason })
      const host = status?.hosts?.[0]
      check(status?.domain === domain && status.open === false && status.locked === false &&
        status.hosts?.length === 1 && host?.name === name && host.generation === 1 &&
        host.state === 'pending' && host.recorded === null,
        'Expected a closed gate and one pending first install. Check homelab enrollment status before booting.')
      const ledger = await io.request(address, '/hosts', { bearer: token, reason })
      check(ledger?.open === false && ledger.worker_commit === revision && ledger.hosts &&
        typeof ledger.hosts === 'object' && !Array.isArray(ledger.hosts) && !Object.keys(ledger.hosts).length,
        'The deployed revision or enrollment records differ from the first-install plan. Check the Worker before booting.')
      return
    } catch (error) {
      // Retry reads only while Cloudflare provisions the custom domain.
      if (!(error instanceof Stop) || error.code !== 'provider' || retry >= 5 ||
        !/ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ERR_SSL|HTTP (404|5\d\d)/.test(error.message)) throw error
      await delay(5000)
    }
  }
}

export async function activate(journal: Journal, env: Environment, domain: string, cf: Cloudflare, preview: boolean): Promise<Result> {
  const gh = env.github, io = gh.io, state = journal.state
  check(!Object.hasOwn(env.variables, 'LAB_ENABLED'), 'LAB_ENABLED must be a repository variable. Remove the production environment override first.')
  const enabled = gh.variables.LAB_ENABLED === 'true'
  check(!enabled || state.activation, 'Live deployments are already enabled. Check homelab enrollment status.')
  if (enabled && state.activation.completed) return alreadyActive(journal, gh, domain)
  const { revision, binding, recheck } = await verifiedPreflight(journal, env, domain)
  const host = await firstHost(gh, revision)
  let saved = state.activation
  check(!saved || (/^[0-9a-f]{24}$/.test(saved.attempt) && /^[0-9a-f]{40}$/.test(saved.revision)),
    'Check the first deployment receipt in 1Password.')
  check(!saved?.completed || enabled, 'This lab was disabled after activation. Check its deployment history before re-enabling it.')
  const label = 'First deployment'
  let run = saved && await gh.findSent('deploy', label + ' ' + saved.attempt, saved.sent)
  if (saved && (saved.binding !== binding || saved.host !== host || saved.revision !== revision)) {
    check(!enabled && !saved.completed, 'This lab is already active. Check homelab enrollment status.')
    if (run) {
      const previous = await gh.api('actions/runs/' + run)
      check(previous.status === 'completed' && previous.head_sha === saved.revision && previous.actor?.login === gh.login,
        'The previous first deployment is still running or unconfirmed. Check ' + gh.url(run) + ' before proceeding.')
    }
    // Replacing a stale, unfinished approval requires another explicit
    // confirmation. Never reuse it to take over an existing installation.
    if (await cf.published()) {
      check(saved.host === host, 'A different first host is already published. Check homelab enrollment status.')
      await verifyGate(journal, domain, saved.revision, host)
    }
    run = saved = undefined
  } else if (!saved) {
    check(!await cf.published(), 'The enrollment Worker already exists. Check its deployment history before continuing.')
  }
  const attempt = saved?.attempt ?? hex(12)
  const title = label + ' ' + attempt
  check(!enabled || run, 'Deployments were enabled outside this request. Check homelab enrollment status.')
  const data = { repo: gh.repo, domain, revision, host, enabled }
  const plan = enabled ? 'Verify the live enrollment service for ' + domain :
    copy.activatePlan(gh.repo, domain, host, revision.slice(0, 8))
  if (preview) return { data, text: plan }
  const current = async () => {
    await recheck()
    check((gh.variables.LAB_ENABLED === 'true') === enabled, 'LAB_ENABLED changed outside setup. Check GitHub Actions before continuing.')
  }
  if (!enabled) {
    io.note(plan, label)
    await io.confirm(copy.activateConfirm, { active: 'Yes, deploy', inactive: 'No, cancel' })
    await current()
  }
  if (!run) {
    if (!saved) state.activation = { binding, host, revision, attempt }
    run = await gh.dispatchOnce(state.activation, 'sent', () => journal.save(), 'deploy', title,
      { activate_revision: revision, reason: attempt })
  }
  io.cancelHint = `Run homelab activate --repo ${gh.repo} to resume checking the enrollment service.`
  try {
    await gh.wait(run, 'deploy', title, { revision, label, jobs: ['deploy (deploy)'] })
  } catch (error) {
    if (error instanceof Failed && !enabled) {
      io.diagnostics.capture(label, error)
      state.activation.attempt = hex(12)
      delete state.activation.sent
      await journal.save()
    }
    throw error
  } finally { io.cancelHint = undefined }
  await io.working('Verifying the enrollment gate and host...', () => verifyGate(journal, domain, revision, host))
  await current()
  // Enabling future pushes is the last change. A stopped run or a failed
  // custom-domain check must never turn on fleet deployment.
  if (!enabled) {
    const edit = Object.hasOwn(gh.variables, 'LAB_ENABLED')
    await gh.api('actions/variables' + (edit ? '/LAB_ENABLED' : ''), edit ? 'PATCH' : 'POST',
      { name: 'LAB_ENABLED', value: 'true' })
  }
  check((await gh.api('actions/variables/LAB_ENABLED')).value === 'true',
    'GitHub did not confirm LAB_ENABLED. Check the repository variable before retrying.')
  if (!state.activation.completed) {
    state.activation.completed = true
    await journal.save()
  }
  return { data: { ...data, enabled: true, run: gh.url(run), open: false, verified: true }, text: copy.activated(domain, host, gh.repo) }
}
