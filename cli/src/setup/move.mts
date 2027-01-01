import { Environment, GitHub } from '../github.mts'
import { check, decode, IO, repoPattern, sha256, Stop, type Data } from '../io.mts'
import { stable, Vault, type Journal } from '../vault.mts'
import { Cloudflare } from './cloudflare.mts'
import { standaloneCopy as copy } from './standalone-copy.mts'
import { Tailnet } from './tailnet.mts'

// What a move leaves in the setup record. Hashing the old GitHub token lets
// every later run refuse it, without another write before a new one is saved.
export type Moved = { from?: string, token?: string, trust?: { id: string, subject: string }, done?: boolean }
export type Move = { from: string, account: boolean, trust?: Moved['trust'] }

const workflows = ['deploy', 'preflight', 'credentials', 'enrollment', 'backup-test']

export const staleToken = (journal: Journal) => {
  const { token } = journal.state.moved ?? {}
  return !!token && sha256(journal.vault.get('github', 'actions-token')) === token
}

export const refused = (vault: string, owner: string, reason: string) =>
  new Stop(copy.vaultInUse(vault, owner) + (reason && '\n' + copy.moveRefused(reason)), 'vault_in_use', 1, {
    resolution: 'Continue with that lab, or choose a different domain for a new one.',
    effect: 'Your existing lab and its saved credentials are unchanged.', retry: 'homelab init --repo ' + owner,
  })

// Read only. Every answer has to prove that nothing was deployed from the old
// repository and that nothing it started can still finish later.
export async function reviewMove(io: IO, vault: Vault, state: Data, repo: string, domain: string, list: Data[]): Promise<Move> {
  const from = state.target?.repo
  check(typeof from === 'string' && repoPattern.test(from), 'Invalid setup receipt.')
  try {
    return await io.stage(copy.moveChecking(from), async () => {
      const login = repo.split('/')[0]
      check(from.split('/')[0].toLowerCase() === login.toLowerCase(), 'it belongs to another GitHub account.')
      check(state.target.domain === domain, 'its setup record names another domain.')
      check(!state.activation, 'its first deployment was already requested.')
      check(!state.rotation, 'a credential rotation is unfinished.')
      const recent = Object.values(state.preflight?.sent ?? {}).some(at => !(Date.parse(String(at)) + io.listingDelay < Date.now()))
      check(!recent, 'it sent a request to GitHub moments ago. Try again in a few minutes.')
      const old = await new GitHub(io, from).inspect(login)
      await old.checkSubject()
      const env = await new Environment(old, 'production').load()
      check(old.variables.LAB_ENABLED !== 'true' && env.variables.LAB_ENABLED !== 'true', 'its deployments are enabled (LAB_ENABLED is true).')
      check([undefined, domain].includes(old.variables.LAB_DOMAIN), 'its GitHub settings name another domain.')
      check(!state.binding?.staging && !old.environments.includes('staging'), 'it has a staging environment. Moving one is not supported.')
      const recovery = list.find(v => v.name === domain + '-recovery')?.id
      check([undefined, vault.name].includes(env.variables.OP_VAULT) && [undefined, recovery].includes(env.variables.RECOVERY_VAULT_ID),
        'it uses vaults with other names.')
      const hosts = decode(await old.file('hosts.json', 'main'), 'its hosts.json could not be read.')
      check(stable(hosts) === '{}', 'its hosts.json on main lists hosts.')
      for (const workflow of workflows) {
        const runs = (await old.api(`actions/workflows/${workflow}.yml/runs?branch=main&per_page=100`)).workflow_runs
        check(Array.isArray(runs), 'GitHub did not list its workflow runs.')
        const busy = runs.find((r: Data) => r.status !== 'completed' && r.event !== 'pull_request')
        check(!busy, 'a workflow has not finished yet (' + (busy && old.url(busy.id)) + ').')
      }
      const cf = await Cloudflare.inspect(domain, env)
      check(!await cf.published(), 'its enrollment Worker is published on Cloudflare.')
      const tailnet = await Tailnet.inspect(io, env)
      const current: Data = { account: cf.account, zone: cf.zone, tailnet: tailnet.suffix, lab: vault.id, recovery }
      const changed = Object.keys(current).filter(key => Object.hasOwn(state.binding ?? {}, key) && state.binding[key] !== current[key])
      check(!changed.length, 'its saved ' + changed.join(' and ') + ' differs from the one you are signed in to.')
      const id = env.variables.TAILSCALE_FEDERATED_CLIENT_ID
      return { from: old.repo, account: !!env.secrets.OP_SERVICE_ACCOUNT_TOKEN,
        ...(id && { trust: { id, subject: old.subject + ':environment:production' } }) }
    })
  } catch (error) {
    if (!(error instanceof Stop) || error.code === 'cancelled') throw error
    throw refused(vault.name, from, error.message)
  }
}

export function moveSteps(moved: Moved, account: boolean, repo: string) {
  const { from, token, trust } = moved
  return [
    ...(token ? ['Ask for a new GitHub token that covers only ' + repo + ' and never use the old one'] : []),
    ...(trust ? [`Remove the Tailscale trust for ${from} (${trust.id}) after ${repo} has its own`] : []),
    ...(account ? ['Create a new 1Password service account, then ask you to revoke the old one'] : []),
  ]
}

export async function confirmMove(io: IO, move: Move, repo: string, saved: boolean) {
  const { from, account, trust } = move
  io.note(copy.movePlan(from, repo, moveSteps({ from, trust, token: saved ? 'saved' : undefined }, account, repo)), copy.moveTitle)
  await io.confirm(copy.moveConfirm(from, repo), { active: 'Yes, move it', inactive: 'No, cancel', cancelMessage: copy.moveCancelled(from) })
}

// Change the record in memory. Setup saves it in one 1Password edit, so an
// interruption leaves the lab wholly with the old repository or the new one.
export function moveRecord(move: Move, vault: Vault, repo: string) {
  return (state: Data) => {
    state.target.repo = repo
    // These describe the old repository's runs, settings and OIDC subject.
    for (const key of ['trust', 'checks', 'preflight']) delete state[key]
    if (move.account) state['account-production'] ??= { previous: 'legacy' }
    state.moved = newRecord(vault, move)
  }
}

export function newRecord(vault: Vault, move?: Move): Moved {
  const token = vault.get('github', 'actions-token')
  return { ...(move && { from: move.from }), ...(token && { token: sha256(token) }), ...(move?.trust && { trust: move.trust }) }
}

export async function finishMove(journal: Journal, repo: string) {
  const moved: Moved | undefined = journal.state.moved, io = journal.vault.io
  if (!moved || moved.done) return
  if (moved.token) {
    io.guide('https://github.com/settings/personal-access-tokens', copy.moveToken(moved.from, repo), 'Retire old GitHub token')
    await io.confirm('Have you revoked the old GitHub token?', { active: 'Yes, revoked', inactive: 'Not yet' })
  }
  moved.done = true
  await journal.save()
}
