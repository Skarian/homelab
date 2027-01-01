import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { GitHub } from '../github.mts'
import { check, decode, IO, isId, Stop, type Data, type Strings } from '../io.mts'
import { finishCreation, remember, type Target } from '../repository.mts'
import { githubApi } from '../sessions.mts'
import { source } from '../update.mts'
import { standaloneCopy as copy } from './standalone-copy.mts'

const sha = /^[0-9a-f]{40}$/
type Starter = { revision: string, files: Strings }

export function starter(): Starter {
  const bundle = decode(readFileSync(new URL('../starter.json', import.meta.url), 'utf8'))
  check(sha.test(bundle?.revision) && bundle.files?.['hosts.json'] === '{}\n' &&
    bundle.files['.github/workflows/deploy.yml']?.includes(source + '/.github/workflows/deploy.yml@' + bundle.revision),
  'The starter files are missing or damaged. Reinstall the CLI before creating a lab.')
  return bundle
}

export async function actions(gh: GitHub, approved: boolean) {
  const path = 'actions/permissions'
  const policy = await gh.api(path)
  // A personal account has no readable default before its first repository, so
  // this is the earliest point to notice a restriction.
  const link = `https://github.com/${gh.repo}/settings/actions`
  check(policy.allowed_actions !== 'local_only', copy.actionsLocalOnlyError(gh.repo, link))
  if (policy.allowed_actions === 'selected') {
    gh.io.warn(copy.actionsSelectedWarning(source, link))
    gh.io.diagnostics.event('actions-policy', { allowed: 'selected' })
  }
  if (policy.enabled === true) return
  check(policy.enabled === false, copy.actionsDisabledError(gh.repo))
  if (!approved) {
    // Verify that this is a Homelab repository before offering a settings change.
    for (const name of ['credentials', 'deploy']) await gh.file('.github/workflows/' + name + '.yml', 'main')
    await gh.io.confirm(copy.enableActionsPrompt(gh.repo), { active: copy.enableActionsAccept, inactive: copy.enableActionsDecline })
  }
  await gh.io.stage(copy.enablingActions(gh.repo), async () => {
    const { allowed_actions, sha_pinning_required } = policy
    await gh.api(path, 'PUT', { enabled: true, allowed_actions, sha_pinning_required })
    const current = await gh.api(path)
    check(current.enabled === true && (allowed_actions === undefined || allowed_actions === current.allowed_actions) &&
      (sha_pinning_required === undefined || sha_pinning_required === current.sha_pinning_required), copy.actionsDisabledError(gh.repo))
  })
  gh.io.success(copy.enabledActions(gh.repo))
}

// Only GETs are retried. A timeout or lost response on a write is ambiguous.
export async function afterCreation<T>(task: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await task() }
    catch (error) {
      if (attempt >= 7 || !(error instanceof Stop) || !/\bHTTP (404|409)\b/.test(error.message)) throw error
      await delay(Math.min(500 * 2 ** attempt, 5000))
    }
  }
}

// gh's normal OAuth consent does not include permission to publish workflow files.
// Check before creating anything. Never ask gh for the token itself.
async function workflowAccess(io: IO, login: string) {
  const permitted = async () => {
    const raw = await io.run('gh', [...githubApi, '--include', '--method', 'GET', '/user'])
    const split = /\r?\n\r?\n/.exec(raw)
    check(split && decode(raw.slice(split.index + split[0].length)).login === login,
      'The signed-in GitHub account changed. Run homelab init again.')
    const scopes = /^x-oauth-scopes:[ \t]*(.*)$/im.exec(raw.slice(0, split.index))
    return scopes?.[1].split(',').map(s => s.trim()).includes('workflow')
  }
  if (await permitted()) return
  await io.confirm(copy.githubScopePrompt, { active: copy.githubScopeAccept, inactive: copy.githubScopeDecline })
  await io.terminal('gh', ['auth', 'refresh', '--hostname', 'github.com', '--scopes', 'workflow'])
  check(await permitted(), copy.githubScopeDeniedError)
  io.success(copy.githubScopeRefreshed)
}

// Compare Git blob IDs to the bundled bytes, including after a lost ref-update response.
function matches(tree: Data[], files: Strings) {
  const blobs = tree.filter(e => e.type !== 'tree')
  return blobs.length === Object.keys(files).length && blobs.every(e => {
    if (e.mode !== '100644' || e.type !== 'blob' || !Object.hasOwn(files, e.path)) return false
    const content = files[e.path]
    return e.sha === createHash('sha1').update('blob ' + Buffer.byteLength(content) + '\0').update(content).digest('hex')
  })
}

async function seed(gh: GitHub, login: string, plan: Starter) {
  const error = copy.revisionChangedError(gh.repo, source)
  const info = await afterCreation(() => gh.api(''))
  check(info.owner?.login === login && info.permissions?.admin === true && !info.archived &&
    info.fork === false && info.private === false && typeof info.default_branch === 'string', error)
  const branch = info.default_branch
  const path = 'commits/' + encodeURIComponent(branch)
  const base = await afterCreation(() => gh.api(path))
  const tree = base.commit?.tree?.sha
  check(sha.test(base.sha) && sha.test(tree), error)
  const index = await gh.api('git/trees/' + tree + '?recursive=1')
  check(index.sha === tree && index.truncated === false && Array.isArray(index.tree), error)
  if (branch === 'main' && matches(index.tree, plan.files)) return

  // Only replace GitHub's unmodified auto-init README. A retry must have the
  // same GitHub repository ID, even if the owner reused the name.
  check(base.parents?.length === 0 && index.tree.length === 1 &&
    index.tree[0].path === 'README.md' && index.tree[0].mode === '100644' &&
    (await gh.file('README.md', base.sha)).trim() === '# ' + gh.repo.split('/')[1], error)
  if (branch !== 'main') {
    const ref = 'refs/heads/main'
    const refs = await gh.api('git/matching-refs/heads/main')
    check(Array.isArray(refs), error)
    const main = refs.find(item => item.ref === ref) ?? await gh.api('git/refs', 'POST', { ref, sha: base.sha })
    check(main.ref === ref && main.object?.sha === base.sha, error)
    const updated = await gh.api('', 'PATCH', { default_branch: 'main' })
    check(updated.id === info.id && updated.default_branch === 'main', error)
  }
  const created = await gh.api('git/trees', 'POST', {
    tree: Object.entries(plan.files).map(([path, content]) => ({ path, type: 'blob', mode: '100644', content })),
  })
  check(sha.test(created.sha), error)
  const commit = await gh.api('git/commits', 'POST', {
    message: 'Set up Homelab at ' + plan.revision, tree: created.sha, parents: [base.sha],
  })
  check(sha.test(commit.sha) && commit.tree?.sha === created.sha &&
    commit.parents?.length === 1 && commit.parents[0].sha === base.sha, error)
  check((await gh.api('commits/main')).sha === base.sha, error)
  const ref = await gh.api('git/refs/heads/main', 'PATCH', { sha: commit.sha, force: false })
  check(ref.ref === 'refs/heads/main' && ref.object?.sha === commit.sha, error)
  const head = await afterCreation(() => gh.api('commits/main'))
  check(head.sha === commit.sha && head.commit?.tree?.sha === created.sha, error)
}

async function createRepository(io: IO, repo: string) {
  const github = new GitHub(io, repo)
  const started = Math.floor(Date.now() / 1000) * 1000
  try {
    return await io.stage(copy.newRepoCreating(repo), () => github.api('/user/repos', 'POST', {
      name: repo.split('/')[1], private: false, auto_init: true,
    }))
  } catch (error) {
    // Never retry the POST. Only offer to recover a newly visible repository
    // created during this request, and require a second owner decision. seed()
    // still verifies its ID, history and exact contents before any Git write.
    if (!(error instanceof Stop) || error.code === 'cancelled' || /\bHTTP 4\d\d\b/.test(error.message)) throw error
    const detail = io.diagnostics.capture('Create ' + repo, error)
    let found
    try { found = await io.stage(copy.existingChecking(repo), () => github.api('')) }
    catch (lookup) {
      const check = io.diagnostics.capture('Look up ' + repo, lookup)
      throw new Stop(detail + '\n' + check, 'unconfirmed')
    }
    const created = Date.parse(found.created_at)
    if (!(created >= started && created <= Date.now() && isId(found.id) && found.permissions?.admin === true &&
      found.private === false && found.fork === false && found.owner?.login === repo.split('/')[0])) throw error
    io.warn(detail)
    io.note(`https://github.com/${repo}\nGitHub ID ${found.id} · ${found.created_at}`, copy.resumeTitle(repo))
    await io.confirm(copy.resumeConfirm(repo), { active: copy.resumeAccept, inactive: copy.newRepoDecline })
    return found
  }
}

export async function createConfig(io: IO, login: string, repo: string, plan: Starter, pending?: Target) {
  await workflowAccess(io, login)
  let id = pending?.id
  if (!id) {
    io.cancelHint = copy.newRepoInterrupted(repo)
    const response = await createRepository(io, repo)
    check(isId(response?.id) && response.full_name === repo && response.fork === false &&
      response.private === false && response.owner?.login === login, copy.repoSetupFailedError(repo))
    id = response.id
    remember(io, repo, response.id, true)
  }
  io.cancelHint = copy.resumeRepo(repo)
  const gh = new GitHub(io, { repo, id })
  await io.stage(copy.newRepoWaiting(repo), () => seed(gh, login, plan))
  await actions(gh, true)
  finishCreation(io, id!)
  io.cancelHint = copy.interruptedAfterCreation(repo)
  io.success(copy.newRepoCreated(repo))
  return gh
}
