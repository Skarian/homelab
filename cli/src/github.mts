import { setTimeout as delay } from 'node:timers/promises'
import { check, decode, hex, IO, isId, repoPattern, retried, Stop, type Data, type Strings } from './io.mts'
import { githubApi, githubVersion, signIns } from './sessions.mts'
import { Journal, op, stable, Vault } from './vault.mts'
import { ownerCopy } from './setup/setup-copy.mts'
import { standaloneCopy as copy } from './setup/standalone-copy.mts'
import type { Target } from './repository.mts'

const tokensPage = 'https://my.1password.com/developer-tools/infrastructure-secrets'
export class Failed extends Stop {}
export type ExpectedRun = { label: string, revision: string, jobs: string[], completedOnly?: boolean }

// A renamed or transferred repository can share its name with a former lab.
// Check GitHub's actual subject format before issuing Tailscale credentials.
export function subjectPrefix(repo: string, ownerId: number | undefined, id: number | undefined, policy: Data) {
  const [owner, name] = repo.split('/')
  const legacy = 'repo:' + repo
  const immutable = 'repo:' + owner + '@' + ownerId + '/' + name + '@' + id
  const prefix = policy.sub_claim_prefix ?? (policy.use_immutable_subject === true ? immutable :
    policy.use_immutable_subject === false ? legacy : undefined)
  check((policy.use_default === true ||
    (policy.use_default === false && stable(policy.include_claim_keys ?? []) === stable(['repo', 'context']))) &&
    ((prefix === legacy && policy.use_immutable_subject !== true) ||
     (prefix === immutable && policy.use_immutable_subject !== false && isId(ownerId) && isId(id))),
  'Check the GitHub Actions OIDC subject for ' + repo + '. Homelab needs the repository and deployment environment.')
  return prefix
}

// Use the owner's authenticated gh session. Never copy its token to a provider.
export class GitHub {
  io: IO
  repo: string
  login = ''
  variables: Strings = {}
  environments: string[] = []

  id?: number
  private ownerId?: number
  subject = ''
  private confirmed = false

  constructor(io: IO, target: string | Target) {
    const { repo, id } = typeof target === 'string' ? { repo: target, id: undefined } : target
    check(repoPattern.test(repo), 'Use owner/repository for the GitHub repository.')
    this.io = io
    this.repo = repo
    this.id = id
  }

  async api(path: string, method = 'GET', data?: unknown): Promise<Data> {
    // A remembered name can be transferred or recycled. Verify it even on
    // read paths (logs, enrollment, status) that don't call owner().
    if (this.id && !this.confirmed && path && !path.startsWith('/')) await this.api('')
    const route = path.startsWith('/') ? path : 'repos/' + this.repo + (path ? '/' + path : '')
    const args = [...githubApi, '--method', method, route]
    if (data !== undefined) args.push('--input', '-')
    const raw = await this.io.run('gh', args, { data, reason: 'GitHub refused the request. Check gh auth status and repository permissions.' })
    const result = raw ? decode(raw, 'Could not read the GitHub response.') : {}
    if (!path && method === 'GET') {
      check(typeof result?.full_name === 'string' && result.full_name.toLowerCase() === this.repo.toLowerCase() &&
        (!this.id || result.id === this.id),
      copy.savedRepoMismatchError(this.repo + (this.id ? ' (#' + this.id + ')' : ''),
        (result?.full_name ?? 'unknown') + (isId(result?.id) ? ' (#' + result.id + ')' : '')))
      this.confirmed = true
      this.repo = result.full_name
      if (isId(result.id)) this.id = result.id
    }
    return result
  }

  async list(path: string, key: string) {
    const rows: Data[] = []
    const size = key === 'variables' ? 30 : 100
    for (let page = 1; ; page++) {
      const result = await this.api(`${path}?per_page=${size}&page=${page}`)
      check(Array.isArray(result?.[key]) && result[key].length <= size &&
        result[key].every((row: unknown) => row && typeof row === 'object' && !Array.isArray(row)) &&
        Number.isSafeInteger(result.total_count) && result.total_count >= 0,
        `GitHub returned an invalid ${key} listing on page ${page}. Check repository access and retry.`)
      rows.push(...result[key])
      if (rows.length === result.total_count) return rows
      check(result[key].length === size && rows.length < result.total_count, 'Incomplete GitHub listing. Check the repository.')
    }
  }

  async ownership(login?: string) {
    this.login = login ?? (await signIns.gh(this.io)).login
    const info = await this.api('')
    check(info.owner?.login === this.login && this.login === this.repo.split('/')[0], copy.wrongOwnerError(this.repo, this.login))
    this.ownerId = info.owner.id
    check(info.permissions?.admin === true, copy.missingAdminError(this.repo, this.login))
    check(info.default_branch === 'main', copy.wrongDefaultBranchError(this.repo, info.default_branch))
    return info
  }

  async checkSubject() {
    const policy = await this.api('actions/oidc/customization/sub')
    this.subject = subjectPrefix(this.repo, this.ownerId, this.id, policy)
  }

  async owner(login?: string) {
    await this.ownership(login)
    this.variables = Object.fromEntries((await this.list('actions/variables', 'variables')).map(v => [v.name, v.value]))
    return this
  }

  async file(path: string, revision: string) {
    check(revision === 'main' || /^[a-f0-9]{40}$/.test(revision), 'Invalid GitHub revision.')
    const file = await this.api('contents/' + path + '?ref=' + revision)
    check(file?.encoding === 'base64' && file.type === 'file' && !file.target && !file.submodule_git_url &&
      typeof file.content === 'string', 'GitHub did not return ' + path + ' from the selected commit.')
    return Buffer.from(file.content, 'base64').toString('utf8')
  }

  async inspect(login?: string) {
    await this.owner(login)
    this.environments = (await this.list('environments', 'environments')).map(e => e.name)
    const forbidden = ['OP_SERVICE_ACCOUNT_TOKEN', 'STAGING_VAULT_TOKEN', 'STAGING_DENIED_FILE']
    check(!(await this.list('actions/secrets', 'secrets')).some(s => forbidden.includes(s.name)),
      'Remove lab secrets from GitHub repository scope before continuing. They belong only in protected environments.')
    return this
  }

  async pinDomain(domain: string) {
    if (!this.variables.LAB_DOMAIN) {
      await this.api('actions/variables', 'POST', { name: 'LAB_DOMAIN', value: domain })
      this.variables.LAB_DOMAIN = (await this.api('actions/variables/LAB_DOMAIN')).value
    }
    check(this.variables.LAB_DOMAIN === domain, 'GitHub LAB_DOMAIN changed. Run homelab credentials status.')
  }

  async checkWorkflow(name: string, allowDisabled = false) {
    const help = `Check ${name}.yml on main and Actions access at https://github.com/${this.repo}/actions.`
    let info
    try { info = await this.api(`actions/workflows/${name}.yml`) } catch (error) {
      const detail = this.io.diagnostics.capture('Check ' + name + ' workflow', error)
      throw new Stop(help + '\n' + detail, 'provider')
    }
    check(info.path === `.github/workflows/${name}.yml`, help)
    if (allowDisabled && ['disabled_manually', 'disabled_inactivity', 'disabled_fork'].includes(info.state)) return false
    check(info.state === 'active', 'Enable ' + name + '.yml with homelab init or check GitHub Actions. ' + help)
    return true
  }

  async enableWorkflows(names: string[]) {
    for (const name of names) {
      if (await this.checkWorkflow(name, true)) continue
      await this.api(`actions/workflows/${name}.yml/enable`, 'PUT')
      await this.checkWorkflow(name)
    }
  }

  async dispatch(workflow: string, inputs: Data): Promise<number> {
    const send = (extra: Data) => this.api(`actions/workflows/${workflow}.yml/dispatches`, 'POST', { ref: 'main', inputs: { ...inputs, ...extra } })
    let result
    try {
      result = await send({ command: this.io.diagnostics.id }).catch(error => {
        // A lab pinned to older workflows has no command input. GitHub checks
        // inputs before it creates a run, so this refusal is safe to repeat.
        if (error instanceof Stop && /unexpected inputs[^\n]*command/i.test(error.message)) return send({})
        throw error
      })
    } catch (error) {
      const detail = this.io.diagnostics.capture('Dispatch ' + workflow, error)
      throw new Stop('Dispatch unconfirmed. Check GitHub Actions before retrying ' + workflow + '.yml.\n' + detail, 'unconfirmed')
    }
    check(isId(result.workflow_run_id), 'Check GitHub Actions before retrying. The run ID was not returned.')
    this.io.diagnostics.event('dispatched', { workflow, run: result.workflow_run_id, runUrl: this.url(result.workflow_run_id) })
    return result.workflow_run_id
  }

  url(id: number) {
    check(isId(id), 'Invalid workflow run ID.')
    return `https://github.com/${this.repo}/actions/runs/${id}`
  }

  async findDispatch(workflow: string, title: string): Promise<number | undefined> {
    const recent = await this.api(`actions/workflows/${workflow}.yml/runs?branch=main&event=workflow_dispatch&per_page=100`)
    const matches = recent.workflow_runs.filter((row: Data) => row.display_title === title)
    // Queued duplicates start in order and the first deployment lets only the
    // earliest one proceed. Follow that run, unless it was cancelled.
    const usable = matches.filter((row: Data) => row.conclusion !== 'cancelled')
    const ids = (usable.length ? usable : matches).map((row: Data) => row.id)
    return ids.length ? Math.min(...ids) : undefined
  }

  // GitHub can accept a dispatch, lose the reply and list the run late. A
  // missing run proves nothing until its listing has had time to catch up.
  async findSent(workflow: string, title: string, sent?: string) {
    const deadline = sent ? Math.min(Date.now(), Date.parse(sent)) + this.io.listingDelay : 0
    for (;;) {
      const run = await this.findDispatch(workflow, title)
      if (run || !(Date.now() < deadline)) return run
      await this.io.working('Waiting for GitHub to list the earlier request...', () => delay(5000))
    }
  }

  // Record the request durably before sending it, so another session can tell
  // an unsent request from one whose reply was lost.
  async dispatchOnce(record: Data, key: string, save: () => Promise<void>, workflow: string, title: string, inputs: Data) {
    const run = await this.findSent(workflow, title, record[key])
    if (run) return run
    record[key] = new Date().toISOString()
    await save()
    return this.dispatch(workflow, inputs)
  }

  async failedLog(id: number, attempt: number) {
    check(isId(id) && isId(attempt), 'Invalid workflow run or attempt.')
    const log = await this.io.run('gh', ['run', 'view', String(id), '--repo', this.repo,
      '--attempt', String(attempt), '--log-failed'], {
      activity: 'Reading failed GitHub Actions steps...', reason: 'Could not download the failed steps.',
    })
    return this.io.diagnostics.clean(log)
  }

  async wait(id: number, workflow: string, title?: string, expected?: ExpectedRun) {
    const runUrl = this.url(id)
    this.io.diagnostics.event('workflow', { workflow, run: id, runUrl })
    this.io.log(runUrl)
    const label = expected?.label ?? (title ? (workflow === 'credentials' ? 'Credential check' : 'Credential rollout') : 'Enrollment dispatch test')
    const spin = this.io.spin(`Waiting for ${label} on main...`, true)
    // One failed read says nothing about the run. Allow about two minutes.
    const read = <T,>(task: () => Promise<T>) => retried(this.io, task, 12)
    let run: Data
    try {
      for (;;) {
        run = await read(() => this.api('actions/runs/' + id))
        check(run.id === id && run.event === 'workflow_dispatch' && run.head_branch === 'main' &&
          run.path === `.github/workflows/${workflow}.yml`, 'Unexpected GitHub Actions run. Inspect Actions before resuming.')
        if (expected) check(run.head_sha === expected.revision,
          'GitHub started a different revision. Inspect ' + runUrl + ' and rerun preflight on the current main branch.')
        if (run.status === 'completed') break
        check(!expected?.completedOnly, 'This rehearsal is still in progress. Run homelab preflight to follow it.')
        await delay(this.io.pollDelay)
      }
      // GitHub prefixes jobs run from our reusable workflows with the caller job name.
      const jobs: Data[] = (await read(() => this.list(`actions/runs/${id}/jobs`, 'jobs'))).map(job => ({
        ...job, name: typeof job.name === 'string' ? job.name.replace(/^homelab \/ /, '') : '',
      }))
      if (!title) {
        check(run.conclusion === 'skipped' && run.display_title === 'Enrollment dispatch check' &&
          jobs.length && jobs.every(j => j.conclusion === 'skipped'), 'The dispatch test did not skip every job. Inspect Actions.')
      } else {
        check(run.display_title === title && run.actor.login === this.login && run.run_attempt === 1,
          'Unexpected verification run. Check Actions before continuing.')
        const primary = workflow === 'credentials' ? 'verify' : 'deploy'
        const missing = expected?.jobs.filter(name => !jobs.some(j => j.name === name && j.conclusion === 'success'))
        const complete = missing ? !missing.length : jobs.some(j =>
          (j.name === primary || (primary === 'deploy' && j.name === 'deploy (deploy)')) && j.conclusion === 'success')
        if (run.conclusion !== 'success' || !complete) {
          const issues = jobs.filter(job => job.conclusion !== 'success' && job.conclusion !== 'skipped')
            .map(job => [job.name, job.conclusion, ...(job.steps ?? [])
              .filter((step: Data) => !['success', 'skipped'].includes(step.conclusion)).map((step: Data) => step.name)].join(' · '))
          if (missing?.length) issues.unshift('Required jobs did not pass: ' + missing.join(', '))
          let detail = ''
          try { detail = await this.failedLog(id, run.run_attempt) }
          catch (error) { detail = this.io.diagnostics.capture('Read failed workflow steps', error) }
          const message = ['The protected workflow did not pass. ' + runUrl, ...issues, detail,
            'Inspect this run with homelab logs --run ' + id + ' --repo ' + this.repo + '. Run the same setup command after fixing the failure.']
            .filter(Boolean).join('\n')
          throw new Failed(this.io.diagnostics.failure(label, message, { run: id, attempt: run.run_attempt }))
        }
      }
      spin.done(`${label} passed`)
    } catch (err) {
      spin.fail(`${label} failed`)
      throw err
    }
  }

  async askToken() {
    this.io.guide('https://github.com/settings/personal-access-tokens/new?name=Homelab+enrollment&target_name=' +
      this.login + '&actions=write&expires_in=none', [
      ownerCopy.github(this.repo),
      'Setup tests it with a skipped run on main.',
    ].join('\n'), 'GitHub enrollment token')
    const token = await this.io.ask('Paste the new fine-grained GitHub token', { hidden: true })
    check(/^github_pat_[A-Za-z0-9_]{30,}$/.test(token), 'Expected a fine-grained GitHub token starting with github_pat_.')
    return token
  }

  // Start a run that skips every job, to prove the token can start Deploy.
  async testToken(token: string): Promise<number> {
    const result = await this.io.request('api.github.com', `/repos/${this.repo}/actions/workflows/deploy.yml/dispatches`, {
      method: 'POST', bearer: token, headers: { 'X-GitHub-Api-Version': githubVersion },
      data: { ref: 'main', inputs: { check_dispatch: 'true', trial: '', reason: 'dispatch check' } },
      reason: 'GitHub token test failed. Confirm Actions read and write permission on ' + this.repo + '.',
    })
    check(isId(result.workflow_run_id), 'GitHub accepted the token but returned no run ID. Check Actions, then retry.')
    return result.workflow_run_id
  }
}

export class Environment {
  github: GitHub
  name: 'production' | 'staging'
  path: string
  exists: boolean
  policyMissing = false
  variables: Strings = {}
  secrets: Strings = {}

  constructor(github: GitHub, name: 'production' | 'staging') {
    this.github = github
    this.name = name
    this.path = 'environments/' + name
    this.exists = github.environments.includes(name)
  }

  async load() {
    if (this.exists) {
      await this.verify(true)
      this.variables = Object.fromEntries((await this.github.list(this.path + '/variables', 'variables')).map(v => [v.name, v.value]))
      this.secrets = Object.fromEntries((await this.github.list(this.path + '/secrets', 'secrets')).map(s => [s.name, s.updated_at]))
    }
    return this
  }

  async verify(allowEmpty = false) {
    const policy = (await this.github.api(this.path)).deployment_branch_policy
    check(policy?.custom_branch_policies === true && policy.protected_branches === false,
      `Restrict GitHub ${this.name} to selected branches and tags with only main allowed.`)
    const rules = await this.github.list(this.path + '/deployment-branch-policies', 'branch_policies')
    this.policyMissing = !rules.length
    check((allowEmpty && !rules.length) || (rules.length === 1 && rules[0].name === 'main' && rules[0].type === 'branch'),
      'Require exactly one main branch rule on the ' + this.name + ' environment.')
  }

  async prepare() {
    if (!this.exists) {
      await this.github.api(this.path, 'PUT', { deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } })
      this.exists = this.policyMissing = true
    }
    if (this.policyMissing)
      await this.github.api(this.path + '/deployment-branch-policies', 'POST', { name: 'main', type: 'branch' })
    await this.verify()
  }

  get(key: string) {
    return this.variables[key] ?? this.github.variables[key] ?? ''
  }

  async setVariable(name: string, value: string) {
    check(typeof value === 'string' && value && !name.startsWith('LAB_ENABLED'), 'Unexpected environment setting.')
    if (this.get(name) === value) return
    const path = this.path + '/variables'
    const edit = Object.hasOwn(this.variables, name)
    await this.github.api(edit ? path + '/' + name : path, edit ? 'PATCH' : 'POST', { name, value })
    check((await this.github.api(path + '/' + name)).value === value, 'GitHub could not verify ' + name + '.')
    this.variables[name] = value
  }

  async secret(name: string, value: string) {
    await this.verify()
    await this.github.io.run('gh', ['secret', 'set', name, '--env', this.name, '--repo', this.github.repo],
      { data: value, reason: `Check permission to write the ${this.name} environment secret ${name}.` })
    const receipt = await this.github.api(this.path + '/secrets/' + name)
    check(receipt.name === name && receipt.updated_at, 'GitHub did not confirm saving secret ' + name + '.')
    this.secrets[name] = receipt.updated_at
  }

  async linkVault(journal: Journal, vault: Vault, recovery?: Vault, rotate = false) {
    const io = this.github.io
    const name = recovery ? 'OP_SERVICE_ACCOUNT_TOKEN' : 'STAGING_VAULT_TOKEN'
    const key = 'account-' + this.name
    const current = journal.state[key]
    const target = recovery ? [vault.id, recovery.id] : [vault.id]
    const request = rotate ? journal.state.rotation.id : null
    const old = current?.label || current?.previous || (this.secrets[name] ? 'legacy' : '')
    if (current?.pending) {
      const pending = current.pending
      check(stable(current.target) === stable(target) && new RegExp('^homelab-' + this.name + '-[a-f0-9]{8}$').test(pending),
        'Check the reserved service account and its vaults.')
      if (this.secrets[name] && this.secrets[name] !== current.before) {
        check(current.verified, 'Unexpected new service account. Check access before retrying.')
        check(await io.ask(`The GitHub secret changed during handoff. Type ${pending} to confirm this was your change`, { placeholder: pending }) === pending,
          'Handoff remains pending.')
        journal.state[key] = { target, label: pending, updated: this.secrets[name], request, previous: current.previous || '' }
        await journal.save()
        return
      }
      io.guide(tokensPage,
        `An earlier setup attempt was interrupted while creating ${pending}. Revoke it in 1Password if present because its token cannot be read twice.`,
        'Clean up interrupted service account')
      check(await io.ask('Type the reserved account name to retry ' + pending, { placeholder: pending }) === pending, 'Reservation retained.')
    } else if (this.secrets[name] && (!rotate || request === current?.request)) {
      if (current) {
        check(stable(current.target) === stable(target) && current.updated === this.secrets[name],
          'Service account changed outside setup. Verify it or run homelab credentials rotate vault.')
        return
      }
      if (!recovery || this.get('RECOVERY_VAULT_ID') === recovery.id) return
    }
    await io.stage('Linking the 1Password service account to GitHub...', async () => {
      const label = `homelab-${this.name}-${hex(4)}`
      journal.state[key] = { pending: label, before: this.secrets[name] ?? null, target, previous: old }
      await journal.save()
      const args = ['service-account', 'create', label, '--raw', '--vault', vault.name + ':read_items']
      if (recovery) args.push('--vault', recovery.name + ':read_items,write_items')
      const reason = 'Check permission to create 1Password service accounts.'
      let token
      try {
        token = await io.run('op', args, { reason, failure: stderr =>
          /\b40[13]\b|forbidden|permission|not allowed|not authorized|unauthorized|unknown (?:flag|command)/i.test(stderr) ? new Stop(reason, 'refused') : undefined })
      } catch (error) {
        // A clear refusal created nothing. After a timeout the account may
        // exist, so that reservation stays.
        if (error instanceof Stop && error.code === 'refused') {
          if (current) journal.state[key] = current
          else delete journal.state[key]
          await journal.save()
        }
        throw error
      }
      check(/^ops_[a-zA-Z0-9_.=-]{25,}$/.test(token), '1Password did not return a service account token.')
      const access = await op(io, ['vault', 'list'], undefined, { OP_SERVICE_ACCOUNT_TOKEN: token, OP_ACCOUNT: '' })
      check(stable(access.map((v: Data) => v.id).sort()) === stable([...target].sort()), 'Unexpected service account vault access.')
      journal.state[key].verified = true
      await journal.save()
      await this.secret(name, token)
      journal.state[key] = { target, label, updated: this.secrets[name], request, previous: old }
      await journal.save()
    })
  }
}
