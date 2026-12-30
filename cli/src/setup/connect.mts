import { requireTools, reviewReads } from '../doctor.mts'
import { Environment, GitHub } from '../github.mts'
import { check, domainPattern, executable, IO, isId, repoPattern, Stop, usage, type Data } from '../io.mts'
import type { Result } from '../output.mts'
import { remember, remembered, type Target } from '../repository.mts'
import { GitHubLogin, signIns } from '../sessions.mts'
import { source } from '../update.mts'
import { actions, afterCreation, createConfig, starter } from './create.mts'
import { standaloneCopy as copy } from './standalone-copy.mts'

export async function signIn(io: IO, offer: boolean): Promise<string> {
  let user
  try { user = await io.stage(copy.githubChecking, () => signIns.gh(io)) }
  catch (error) {
    if (!offer || !io.interactive || !(error instanceof GitHubLogin)) throw error
    await io.confirm(copy.githubSignInPrompt, { active: copy.githubSignInAccept, inactive: copy.githubSignInDecline })
    await io.terminal('gh', ['auth', 'login', '--hostname', 'github.com', '--web', '--skip-ssh-key'])
    user = await signIns.gh(io)
  }
  check(typeof user.login === 'string' && /^[a-zA-Z0-9-]+$/.test(user.login), 'GitHub did not identify a personal account.')
  io.success(copy.githubChecked(user.login))
  return user.login
}

async function repositories(io: IO, login: string) {
  const gh = new GitHub(io, source)
  const repos = new Map<string, string>()
  await io.stage(copy.githubLoadingRepos, async () => {
    for (let page = 1; ; page++) {
      const rows = await gh.api('/user/repos?affiliation=owner&sort=full_name&per_page=100&page=' + page)
      check(Array.isArray(rows) && rows.length <= 100, 'GitHub returned an invalid repository list.')
      for (const row of rows) {
        const name = row?.full_name
        check(typeof name === 'string' && repoPattern.test(name) && name.split('/')[0] === login &&
          !repos.has(name.toLowerCase()), 'GitHub returned an unexpected repository. Check the signed-in account.')
        repos.set(name.toLowerCase(), name)
      }
      if (rows.length < 100) break
    }
  })
  return repos
}

async function chooseExisting(io: IO, names: Map<string, string>) {
  const choices = [...names.values()].map(repo => ({ value: repo, label: repo }))
  if (choices.length) {
    const pick = await io.choose(copy.existingPickPrompt, [...choices, { value: '', label: copy.existingManualOption }],
      choices.find(c => c.value.toLowerCase().endsWith('/homelab-config'))?.value)
    if (pick) return pick
  } else io.log(copy.existingNoRepos)
  return io.ask(copy.existingManualPrompt, { validate: name => repoPattern.test(name) ? undefined : copy.invalidRepoFormatError })
}

const validName = (name: string) => /^(?!\.{1,2}$)[a-zA-Z0-9_.-]{1,100}$/.test(name) && !/\.git$/i.test(name)
function conflict(names: Map<string, string>, repo: string) {
  return names.has(repo.toLowerCase()) ? copy.newRepoConflict(repo) : undefined
}

async function create(io: IO, login: string, names: Map<string, string>, name?: string, preview = false,
  before?: (repo: string) => Promise<void>) {
  const prefix = login + '/'
  const pending = remembered(io, true)
  const resume = pending?.repo.startsWith(prefix) ? pending : undefined
  if (resume) names.delete(resume.repo.toLowerCase())
  const suggested = resume?.repo.slice(prefix.length) ?? 'homelab-config'
  name ??= await io.ask(copy.newRepoPrompt(login, suggested), {
    defaultValue: suggested, placeholder: suggested,
    validate: value => validName(value) ? conflict(names, prefix + value) : copy.invalidRepoNameError,
  })
  usage(validName(name), copy.invalidRepoNameError)
  const requested = prefix + name
  const repo = resume?.repo.toLowerCase() === requested.toLowerCase() ? resume.repo : requested
  check(!names.has(repo.toLowerCase()), copy.newRepoConflict(repo))
  const continuing = resume?.repo === repo
  const plan = starter()
  const description = (continuing ? copy.resumeRepo(repo) : copy.newRepoPlan(repo, source)) +
    '\n\n  ' + source + ' @ ' + plan.revision
  if (preview) return { result: { text: description + '\n\n' + copy.newRepoPreview(repo),
    data: { repo, source, revision: plan.revision, public: true, create: !continuing, remembered: false } } }
  io.note(description, continuing ? copy.resumeTitle(repo) : copy.newRepoTitle(repo))
  await io.confirm(continuing ? copy.resumeConfirm(repo) : copy.newRepoConfirm(repo), {
    active: continuing ? copy.resumeAccept : copy.newRepoAccept, inactive: copy.newRepoDecline,
    cancelMessage: copy.newRepoCancelled })
  // Refuse a conflicting destination before publishing anything.
  await before?.(repo)
  try { return { github: await createConfig(io, login, repo, plan, continuing ? resume : undefined) } }
  catch (error) {
    if (error instanceof Stop && io.cancelHint && !error.message.includes(io.cancelHint)) error.message += '\n' + io.cancelHint
    throw error
  }
}

async function link(gh: GitHub, preview: boolean) {
  const { repo, id, io } = gh
  check(isId(id), 'GitHub did not confirm the repository ID.')
  if (preview) return false
  const save = await io.choose(copy.rememberPrompt(repo), [
    { value: 'yes', label: copy.rememberAccept }, { value: 'no', label: copy.rememberDecline },
  ])
  if (save === 'no') return false
  remember(io, repo, id!)
  io.success(copy.remembered(repo))
  io.cancelHint = copy.interruptedAfterRemember(repo)
  return true
}

export type Started = { target: Target, github: GitHub, env: Environment, created: boolean, saved: boolean }
type Start = { result: Result } | Started
type StartOptions = { command: 'init' | 'connect', retry: string, preview: boolean, providers: boolean, repo?: string, name?: string,
  stage?: boolean, review?: boolean, requested?: string,
  before?: (repo: string) => Promise<void> }

export async function start(io: IO, opts: StartOptions, available = executable): Promise<Start> {
  const { preview, providers, retry } = opts
  const setup = opts.command === 'init'
  usage(!opts.name || validName(opts.name), copy.invalidRepoNameError)
  usage(!opts.repo || repoPattern.test(opts.repo), copy.invalidRepoFormatError)
  if (!io.interactive && !opts.name && !opts.repo)
    throw new Stop(setup ? copy.nonInteractiveRepoError : 'Specify homelab connect OWNER/REPO --dry-run.', 'input_required', 3)
  if (io.interactive) io.intro(setup ? copy.welcomeTitle : copy.connectSummary)
  let createLab = !!opts.name
  if (setup && !createLab) {
    io.log(copy.welcomeIntro)
    createLab = await io.choose(copy.modePrompt, [
      { value: 'new', label: copy.modeNewLabel, hint: copy.modeNewHint },
      { value: 'existing', label: copy.modeExistingLabel, hint: copy.modeExistingHint },
    ]) === 'new'
  }
  await requireTools(io, available, preview, ['gh'])
  await reviewReads(io, 'providers', copy.githubIntro, providers, retry, copy.githubConfirm, copy.githubTitle)
  const login = await signIn(io, !preview)
  const names = opts.repo ? new Map<string, string>() : await repositories(io, login)
  let gh: GitHub
  if (createLab) {
    if (!preview) await requireTools(io, available, false)
    const request = await create(io, login, names, opts.name, preview, opts.before)
    if (request.result) return { result: request.result }
    gh = request.github
  } else {
    const repo = opts.repo ?? await chooseExisting(io, names)
    usage(repoPattern.test(repo), copy.invalidRepoFormatError)
    check(repo.split('/')[0].toLowerCase() === login.toLowerCase(), copy.wrongOwnerError(repo, login))
    await reviewReads(io, 'providers', copy.existingInspectIntro(repo), providers, retry,
      copy.existingInspectTitle(repo) + '?', copy.githubTitle)
    gh = new GitHub(io, repo)
  }
  const env = await io.stage(copy.existingChecking(gh.repo), async () => {
    const read = async () => {
      await gh.inspect(login)
      if (setup && !createLab && !preview) await actions(gh, false)
      for (const workflow of ['deploy', 'credentials']) await gh.checkWorkflow(workflow, true)
      return new Environment(gh, 'production').load()
    }
    return createLab ? afterCreation(read) : read()
  })
  const domain = env.get('LAB_DOMAIN') || undefined
  check(!domain || (domainPattern.test(domain) && (!gh.variables.LAB_DOMAIN || gh.variables.LAB_DOMAIN === domain)),
    'Check LAB_DOMAIN in the repository and production environment.')
  io.success(copy.existingVerified(gh.repo, domain))
  const saved = await link(gh, preview)
  const done = { result: { data: { repo: gh.repo, domain, remembered: saved },
    text: preview ? copy.existingVerified(gh.repo, domain) : copy.connectedComplete(gh.repo, domain, saved) } }
  if (!setup) return done
  if (!createLab && !preview) {
    const ready = !!(domain && env.secrets.OP_SERVICE_ACCOUNT_TOKEN && env.get('OP_VAULT') && env.get('RECOVERY_VAULT_ID'))
    // These options ask for changes to a lab that is already set up.
    if (ready && !opts.stage && !opts.review && !opts.requested) return done
    const choice = await io.choose(copy.connectedContinuePrompt(gh.repo), [
      { value: 'yes', label: copy.connectedContinueAccept }, { value: 'no', label: copy.connectedContinueDecline },
    ])
    if (choice === 'no') return done
  }
  return { target: { repo: gh.repo, id: gh.id }, github: gh, env, created: createLab, saved }
}

export async function connect(io: IO, repo: string | undefined, args: Data, available = executable) {
  const preview = !!args['dry-run']
  if (!preview && !io.interactive) throw new Stop('Run homelab connect interactively to save a lab, or use --dry-run.', 'input_required', 3)
  const choice = await start(io, { command: 'connect', repo, providers: !!args['allow-providers'], preview,
    retry: 'homelab connect' + (repo ? ' ' + repo : '') + (preview ? ' --dry-run' : '') }, available)
  check('result' in choice, 'Expected a verified GitHub repository.')
  return choice.result
}
