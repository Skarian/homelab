import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, decode, domainPattern, executable, hex, IO, readDomain, repoPattern, sha256, Stop, usage, type Data } from '../io.mts'
import { Environment, GitHub } from '../github.mts'
import { selection, type Target } from '../repository.mts'
import { source } from '../update.mts'
import { signIn, start, type Started } from './connect.mts'
import { actions, afterCreation } from './create.mts'
import { standaloneCopy as copy } from './standalone-copy.mts'
import { rotationGroups } from '../commands.mts'
import { requireTools, reviewReads, toolStatus } from '../doctor.mts'
import { CloudflareLogin, signIns } from '../sessions.mts'
import { badge, fields, heading, section, type Result } from '../output.mts'
import { dedicated, Journal, metadata, op, stable, Vault } from '../vault.mts'
import { chooseDomain, Cloudflare, slots as cfSlots } from './cloudflare.mts'
import { clientFields, federation, slots as tsSlots, Tailnet, trustBinding, verifyClient } from './tailnet.mts'
import { collectOwner, email, generate, isLogin, otp, terms, verifyKey } from './access.mts'
import { drive, driveConnections, savedDriveProjects } from './drive.mts'
import { savedCredential } from './issuance.mts'
import { staging } from './staging.mts'
import { production, trial, type Schema } from './proof.mts'
import { confirmMove, finishMove, moveRecord, moveSteps, newRecord, refused, reviewMove, staleToken, type Move } from './move.mts'
import { accounts, verifyBinding, workflow } from './rollout.mts'
import { setupCopy } from './setup-copy.mts'
import { activate } from './activate.mts'
import { preflight } from './preflight.mts'
import { preflightCopy } from './preflight-copy.mts'

const legacyStage = 'homelab-staging'
const rotationId = /^[a-f0-9]{32}$/
const missing = (v: Vault, schema: Schema) => Object.entries(schema).flatMap(([title, keys]) =>
  keys.filter(key => !v.get(title, key)).map(key => title + '/' + key))

const groupDescriptions: Record<string, string> = {
  access: 'installer code, deployment password and monitoring password',
  cloudflare: 'Worker, tunnel, dashboard DNS and Terraform R2 tokens',
  tailscale: 'enrollment and platform join-key clients',
  platform: 'host emergency logins and dashboard service tokens',
  staging: 'staging tester password',
  github: 'fine-grained GitHub workflow dispatch token',
  drive: 'Google Drive OAuth grants',
  vault: '1Password service accounts for GitHub Actions',
  certificate: 'staging HTTPS certificate and key',
}

export function options(command: string, args: Data, parts: string[]) {
  const rotating = command === 'credentials rotate'
  usage(!args.all || !parts.length, 'Use --all or list specific credential groups.')
  const groups = args.all ? ['all'] : parts
  usage(!args.resume || (rotating && rotationId.test(args.resume) && !groups.length),
    'Use the --resume ID from credentials status without --all or group names.')
  usage(groups.every(group => rotationGroups.includes(group) || (groups.length === 1 && ['all', 'routine'].includes(group))),
    'Use routine, --all or named groups. Run homelab credentials rotate --help.')
  usage(!args.domain || domainPattern.test(args.domain), 'Check the domain name passed to --domain.')
  usage(!args.repo || repoPattern.test(args.repo), copy.invalidRepoFormatError)
  const retry = ['homelab', command, ...parts, ...(args.all ? ['--all'] : []), ...(args.staging ? ['--staging'] : []),
    ...(args['review-policy'] ? ['--review-policy'] : []),
    ...(args.resume ? ['--resume', args.resume] : []),
    ...(args.repo ? ['--repo', args.repo] : []), ...(args.new ? ['--new', args.new] : []),
    ...(args.domain ? ['--domain', args.domain] : []), ...(args['dry-run'] ? ['--dry-run'] : [])].join(' ')
  return { command, retry, resume: args.resume as string | undefined,
    repo: args.repo as string | undefined, name: args.new as string | undefined,
    providers: !!args['allow-providers'], vaults: !!args['allow-vaults'], review: !!args['review-policy'],
    rotating, groups, stage: !!args.staging || groups.some(g => ['staging', 'certificate'].includes(g)),
    requested: args.domain as string | undefined, preview: !!args['dry-run'] || command === 'credentials status' }
}

type Options = ReturnType<typeof options>

function applyCommand(opts: Options): string {
  if (opts.command === 'credentials rotate') {
    return [
      'homelab credentials rotate',
      ...(opts.repo ? ['--repo', opts.repo] : []),
      ...opts.groups.filter(g => g !== 'all'),
      ...(opts.groups.includes('all') ? ['--all'] : []),
      ...(opts.stage ? ['--staging'] : []),
      ...(opts.resume ? ['--resume', opts.resume] : []),
      ...(opts.requested ? ['--domain', opts.requested] : []),
    ].join(' ')
  }
  return [
    'homelab init',
    ...(opts.repo ? ['--repo', opts.repo] : []),
    ...(opts.review ? ['--review-policy'] : []),
    ...(opts.stage ? ['--staging'] : []),
    ...(opts.requested ? ['--domain', opts.requested] : []),
  ].join(' ')
}

function introTitle(opts: Options): string {
  if (opts.command === 'activate') return opts.preview ? 'First deployment preview' : 'First deployment'
  if (opts.command === 'preflight') return opts.preview ? 'Preflight preview' : 'Homelab preflight'
  if (opts.command === 'credentials status') return 'Homelab credentials status'
  if (opts.rotating) return opts.preview ? 'Homelab credential rotation preview' : 'Homelab credential rotation'
  return opts.preview ? 'Homelab setup preview' : 'Homelab setup'
}

async function selectDomain(env: Environment, stage: Environment | undefined, local: string | undefined, opts: Options) {
  const gh = env.github
  const pins = new Set([gh.variables.LAB_DOMAIN, env.get('LAB_DOMAIN'), stage?.get('LAB_DOMAIN')].filter(Boolean))
  check(pins.size <= 1, 'GitHub LAB_DOMAIN differs between the repository and its environments.')
  const legacy = opts.rotating || gh.variables.LAB_ENABLED === 'true' ||
    ['CLOUDFLARE_ZONE_ID', 'OP_VAULT', 'RECOVERY_VAULT_ID'].some(key => env.get(key)) ||
    env.secrets.OP_SERVICE_ACCOUNT_TOKEN || stage?.secrets.STAGING_VAULT_TOKEN
  if (!pins.size && !legacy) return chooseDomain(gh.io, opts.requested)
  const domain = [...pins][0] || local || (await gh.file('config/domain', 'main')).trim()
  check(domain !== 'lab.invalid', 'Set LAB_DOMAIN on GitHub before using an existing lab with a placeholder domain.')
  check(domainPattern.test(domain) && (!opts.requested || domain === opts.requested),
    'Check the existing domain binding. Setup cannot switch to a different lab domain.')
  return { domain, zone: undefined }
}

async function checkCheckout(io: IO, previous: string) {
  check(readDomain(io.cwd) === previous &&
    !await io.run('git', ['--no-optional-locks', 'status', '--porcelain', '--', 'config/domain']),
    'Local config/domain has uncommitted changes. Keep or revert them before running setup again.')
}

export async function saveDomain(io: IO, previous: string, domain: string) {
  const path = join(io.cwd, 'config/domain')
  const temp = path + '.' + hex(12)
  writeFileSync(temp, domain + '\n', { flag: 'wx' })
  try {
    await checkCheckout(io, previous)
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

function cloudflareReader(io: IO, opts: Options) {
  let offeredLogin = false
  return async <T,>(read: () => Promise<T>, replace: boolean) => {
    try { return await read() }
    catch (error) {
      if (!(error instanceof CloudflareLogin) || opts.command !== 'init' || opts.preview || !io.interactive || offeredLogin) throw error
      offeredLogin = true
      io.note([error.message, replace ? 'This replaces your local Cloudflare session.' :
        'This opens your browser and saves a local Cloudflare session.'].join('\n'), 'Cloudflare sign-in')
      await io.confirm(preflightCopy.signIn, { active: 'Yes, sign in', inactive: 'No, cancel' })
      await io.terminal('cf', ['auth', 'login', ...(replace ? ['--force'] : [])])
      return read()
    }
  }
}

// A new lab binds its vault to its repository. Find a vault that already
// belongs to another lab while there is still nothing to clean up.
async function checkDestination(io: IO, opts: Options, repo: string): Promise<{ domain: string, move?: Move }> {
  await reviewReads(io, 'providers', [copy.cloudIntro, '', copy.cloudScope].join('\n'), opts.providers,
    opts.retry, copy.cloudConfirm, copy.cloudTitle)
  const read = cloudflareReader(io, opts)
  await read(() => io.stage(copy.cloudChecking, () => signIns.cf(io)), false)
  const { domain } = await read(() => chooseDomain(io, opts.requested), true)
  const name = dedicated(domain)
  await reviewReads(io, 'vaults', copy.vaultIntro(name, domain + '-recovery', opts.stage ? domain + '-staging' : undefined),
    opts.vaults, opts.retry + ' --allow-providers', copy.vaultConfirm, copy.vaultTitle)
  const { vault, state, owner, list } = await io.working(copy.vaultChecking, async () => {
    await signIns.op(io)
    const list = await op(io, ['vault', 'list'])
    const vault = await Vault.open(io, name, list, [metadata, 'github'])
    const raw = vault.get(metadata, 'receipts')
    const owner = raw && decode(raw, 'Invalid setup receipt.').target?.repo
    // Also reject a damaged receipt here instead of after creation.
    return { vault, list, owner, state: new Journal(vault, owner || repo, domain).state }
  })
  if (!owner || owner === repo) return { domain }
  const move = await reviewMove(io, vault, state, repo, domain, list)
  await confirmMove(io, move, repo, !!vault.get('github', 'actions-token'))
  return { domain, move }
}

async function inspect(io: IO, opts: Options, target: Target, started?: Started, approved?: Move) {
  const previous = target.local ? readDomain(io.cwd) : undefined
  if (io.interactive && !started) io.intro(introTitle(opts))
  const setup = opts.command === 'init' && !opts.preview && io.interactive
  const extra = opts.command === 'activate' ? 'Read the inventory and preflight results on main.' :
    opts.command === 'preflight' ? 'Read the inventory on main and check the trial DNS and tunnel routes.' : ''
  if (!started) {
    await reviewReads(io, 'providers', [copy.returningProvidersIntro, '', copy.returningProvidersScope,
      opts.stage ? 'Includes both production and staging.' : '', extra].filter(Boolean).join('\n'),
    opts.providers, opts.retry, copy.returningProvidersConfirm, copy.returningProvidersTitle)
  }
  const github = started?.github ?? new GitHub(io, target)
  if (!started) {
    const login = await signIn(io, setup)
    await io.stage(copy.existingChecking(github.repo), () => github.inspect(login))
    if (setup) await actions(github, false)
  }
  const { env, stage, disabled } = await io.stage(copy.existingChecking(github.repo), async () => {
    await github.checkSubject()
    const env = started?.env ?? await new Environment(github, 'production').load()
    const stage = opts.stage ? await new Environment(github, 'staging').load() : undefined
    const inactive = (opts.command === 'init' || opts.command === 'credentials status') &&
      github.variables.LAB_ENABLED !== 'true' && env.get('LAB_ENABLED') !== 'true'
    const names = ['deploy', 'credentials', ...(inactive ? ['preflight', 'enrollment', 'backup-test'] : []),
      ...(inactive && stage ? ['staging', 'staging-cleanup'] : [])]
    const disabled: string[] = []
    for (const name of names) {
      const read = () => github.checkWorkflow(name, inactive)
      if (!(await (started?.created ? afterCreation(read) : read()))) disabled.push(name)
    }
    return { env, stage, disabled }
  })
  if (!started) io.success(copy.existingVerified(github.repo, env.get('LAB_DOMAIN')))
  else await reviewReads(io, 'providers', [copy.cloudIntro, '', copy.cloudScope].join('\n'), opts.providers,
    opts.retry, copy.cloudConfirm, copy.cloudTitle)

  const cloudflareRead = cloudflareReader(io, opts)
  await cloudflareRead(() => io.stage(copy.cloudChecking, () => signIns.cf(io)), false)
  const { domain, zone } = await selectDomain(env, stage, previous?.trim(), opts)
  const cfSpin = io.spin(copy.cloudChecking)
  let cf: Cloudflare, tenant: Tailnet
  try {
    cf = await cloudflareRead(() => Cloudflare.inspect(domain, env), true)
    check(!zone || zone === cf.zone, 'The Cloudflare zone changed. Run homelab credentials status again.')
    tenant = await Tailnet.inspect(io, env)
    cfSpin.done(`Cloudflare (${domain}) and Tailscale (${tenant.suffix}) ready`)
  } catch (err) {
    cfSpin.fail('Cloudflare or Tailscale check stopped')
    throw err
  }

  const sync = previous !== undefined && previous.replace(/\r?\n$/, '') !== domain
  if (sync) {
    check(!opts.rotating, 'Run homelab init to update config/domain before rotating credentials.')
    await checkCheckout(io, previous)
  }
  const name = dedicated(env.get('OP_VAULT') || domain)
  const configuredStage = stage?.get('STAGING_VAULT')
  const stageLabel = stage && (configuredStage ? dedicated(configuredStage) :
    stage.secrets.STAGING_VAULT_TOKEN ? legacyStage : domain + '-staging')
  const recoveryId = env.get('RECOVERY_VAULT_ID')
  io.note(copy.accountSummary(github.repo, domain, tenant.suffix), copy.accountSummaryTitle)
  const scope = [copy.vaultIntro(name, recoveryId ? undefined : domain + '-recovery', stageLabel),
    opts.command === 'activate' ? 'Check the enrollment service and enrollment gate.' : ''].filter(Boolean).join('\n')
  await reviewReads(io, 'vaults', scope, opts.vaults, opts.retry + ' --allow-providers', copy.vaultConfirm, copy.vaultTitle)

  const vSpin = io.spin(copy.vaultChecking)
  let list: Data[], account: string | undefined
  try {
    if (!env.secrets.OP_SERVICE_ACCOUNT_TOKEN) {
      account = (await signIns.op(io)).email
      vSpin.update('Reading 1Password vaults...')
    }
    list = await op(io, ['vault', 'list'])
    vSpin.done(copy.vaultChecked)
    if (account) io.log('1Password  ' + (email.test(account) ? account : 'Check your selected op account'))
  } catch (err) {
    vSpin.fail('1Password check stopped')
    throw err
  }

  const byId = (id: string) => {
    const matches = list.filter(v => v.id === id)
    check(matches.length === 1, 'A configured vault is inaccessible. Restore access in 1Password before continuing.')
    return matches[0].name
  }
  const recovery = await Vault.open(io, recoveryId ? byId(recoveryId) : domain + '-recovery', list, [])
  // Opening a vault with managed titles reads items immediately. Resolve
  // recovery first so even a mistaken binding cannot enumerate its contents.
  const separate = (candidate: string, other: string) =>
    check(candidate.toLowerCase() !== other.toLowerCase(), 'Use distinct vaults for lab, recovery and staging.')
  separate(name, recovery.name)
  if (configuredStage) separate(name, configuredStage)
  for (const selected of [name, recovery.name])
    check(![legacyStage, domain + '-staging'].includes(selected.toLowerCase()), 'The staging vault cannot be used for production.')
  const vault = await io.working('Reading saved lab credentials...', () => Vault.open(io, name, list, [...Object.keys(production), metadata]))
  const receipt = vault.get(metadata, 'receipts')
  const owner = receipt && decode(receipt, 'Invalid setup receipt.').target?.repo
  let move: Move | undefined
  if (owner && owner !== github.repo) {
    // The repository can already exist when setup stopped before the move was
    // saved. Never move a lab back into the shared source repository.
    if (opts.command !== 'init' || target.local || github.repo.toLowerCase() === source.toLowerCase() ||
      github.variables.LAB_ENABLED === 'true' || env.secrets.OP_SERVICE_ACCOUNT_TOKEN) throw refused(vault.name, owner, '')
    const { state } = new Journal(vault, owner, domain)
    move = await reviewMove(io, vault, state, github.repo, domain, list)
    if (!opts.preview && stable(approved) !== stable(move)) await confirmMove(io, move, github.repo, !!vault.get('github', 'actions-token'))
  }
  const journal = new Journal(vault, github.repo, domain, move && moveRecord(move, vault, github.repo))
  // A vault from before setup records has no owner to compare. Its GitHub
  // token cannot be assumed to cover a repository that was never set up.
  if (!receipt && vault.get('github', 'actions-token') && !env.secrets.OP_SERVICE_ACCOUNT_TOKEN) journal.state.moved = newRecord(vault)
  const binding = journal.state.binding ?? {}
  check(!binding.staging || (vault.id !== binding.staging && recovery.id !== binding.staging),
    'The staging vault cannot be used for production.')
  let test: Vault | undefined
  if (stage) {
    const pinned = binding.staging && byId(binding.staging)
    const existing = configuredStage || pinned || (stage.secrets.STAGING_VAULT_TOKEN && legacyStage)
    const selected = existing || domain + '-staging'
    separate(selected, recovery.name)
    separate(selected, name)
    const reason = 'The configured staging vault is inaccessible. Restore access in 1Password.'
    check(!pinned || selected === pinned, reason)
    test = await io.working('Reading staging credentials...', () => Vault.open(io, selected, list, [...Object.keys(trial), metadata]))
    check(!existing || test.id, reason)
  }
  const vaults = test ? [vault, recovery, test] : [vault, recovery]
  for (const v of vaults) io.log(v.id ? copy.vaultFound(v.name) : copy.vaultMissing(v.name))
  check(vault.id || !(env.get('OP_VAULT') || env.secrets.OP_SERVICE_ACCOUNT_TOKEN),
    'Configured lab vault is missing. Check which 1Password account is active.')
  const identity = () => ({ account: cf.account, zone: cf.zone, tailnet: tenant.suffix,
    lab: vault.id, recovery: recovery.id, ...(test && { staging: test.id }) })
  for (const [key, value] of Object.entries(identity()))
    check(!Object.hasOwn(binding, key) || binding[key] === value, 'Restore the original ' + key + ' for this lab.')
  const active = github.variables.LAB_ENABLED === 'true'
  const protectBackup = active || env.get('LAB_VM_BACKUP') === 'true'
  const targets: [Environment, Vault, Schema][] = [[env, vault, production]]
  if (stage && test) targets.push([stage, test, trial])
  const conflicts = targets.flatMap(([target, v, schema]) =>
    v.duplicates(schema).map(path => target.name + '/' + path))
  if (conflicts.length) throw new Stop('Multiple 1Password fields match ' + conflicts.join(', ') + '.', 'ambiguous_field', 1, {
    resolution: 'Open those items in 1Password. Keep one field per label or ID across all sections and rename any duplicates.',
    effect: 'Nothing was changed because setup cannot guess which field to use.',
    retry: 'homelab credentials status --repo ' + github.repo + (stage ? ' --staging' : ''),
  })
  if (opts.resume) {
    const saved = journal.state.rotation ?? journal.state.last
    check(saved && resumeId(saved) === opts.resume && saved.staging === opts.stage,
      'No matching rotation found. Check homelab credentials status and whether --staging was used.')
  }
  const groups = opts.resume && !journal.state.rotation ? new Set<string>() : selectGroups(opts, active, journal.state.rotation)
  const fleet = [...groups].some(g => !['staging', 'certificate'].includes(g))
  return { io, github, env, stage, previous, sync, domain, cf, tenant, vault, recovery, test, vaults, disabled,
    move, journal, identity, active, protectBackup, targets, groups, fleet, review: opts.review }
}

type Setup = Awaited<ReturnType<typeof inspect>>

export function selectGroups(opts: Options, active: boolean, pending?: Data): Set<string> {
  const selected = new Set<string>()
  if (opts.command === 'credentials status') return selected
  if (!opts.rotating) {
    check(!pending, 'Finish the pending rotation before running setup. Check homelab credentials status for the resume command.')
    return selected
  }
  let groups = opts.groups
  if (!groups.length && pending) groups = pending.groups
  if (!groups.length || groups.includes('routine') || groups.includes('all')) {
    const all = groups.includes('all')
    groups = ['access', 'cloudflare', 'tailscale']
    if (active) groups.push('platform')
    if (opts.stage) groups.push('staging')
    if (all) groups.push('drive', 'github', 'vault', ...(opts.stage ? ['certificate'] : []))
  }
  for (const group of groups) selected.add(group)
  check([...selected].every(g => rotationGroups.includes(g)) && (!selected.has('platform') || active),
    'Platform logins are issued by Deploy after production is enabled. There is no offline platform rotation.')
  check(!pending || (stable(pending.groups) === stable([...selected].sort()) && pending.staging === opts.stage),
    'Resume the unfinished rotation with the same groups and --staging option.')
  return selected
}

function resumeId(rotation: Data) {
  // The internal operation ID is also stored in concealed Login fields.
  // Use a separate public reference for retries. It grants no authority.
  check(typeof rotation.id === 'string' && rotationId.test(rotation.id), 'Invalid rotation record. Check 1Password vault history.')
  return sha256('homelab resume ' + rotation.id).slice(0, 32)
}

function resumeCommand(rotation: Data, repo: string) {
  return 'homelab credentials rotate --resume ' + resumeId(rotation) + ' --repo ' + repo + (rotation.staging ? ' --staging' : '')
}

function plan(lab: Setup, available: typeof executable) {
  const { github, env, domain, cf, active, vault, journal, targets, groups, tenant } = lab
  const gaps: string[] = [], displayGaps: string[] = [], warnings: string[] = []
  if (lab.disabled.length) {
    const change = 'Enable ' + lab.disabled.map(name => name + '.yml').join(', ') + ' for setup and future matching GitHub events'
    gaps.push(change)
    displayGaps.push(copy.planEnableWorkflows(lab.disabled.map(name => name + '.yml')))
  }
  const moved = journal.state.moved
  if (moved && !moved.done) {
    const steps = moveSteps({ ...moved, token: staleToken(journal) ? moved.token : undefined }, !!lab.move?.account, github.repo)
    if (moved.token) steps.push('Ask you to revoke the old GitHub token')
    if (lab.move) steps.unshift(`Move the unfinished lab from ${lab.move.from} to ${github.repo}`)
    gaps.push(...steps)
    displayGaps.push(...steps)
  }
  const needed: string[] = [], prepare: string[] = []
  const newClients: string[] = []
  for (const { vault, title, label } of driveConnections(lab.vault, lab.test)) {
    if (!vault.get(title, 'rclone-config')) newClients.push(label)
    else if (!vault.get(title, 'homelab-account') && (!groups.size || groups.has('drive'))) {
      const line = 'Verify the saved Google account for ' + label + ' and save its ID in 1Password'
      gaps.push(line)
      displayGaps.push(copy.planVerifyDrive(label, title !== 'vm-backup' || !lab.protectBackup))
    }
  }
  if (groups.has('drive') || newClients.length) needed.push('rclone')
  if (lab.test && (groups.has('certificate') || missing(lab.test, { tls: trial.tls }).length)) needed.push('openssl')
  const prerequisites = needed.filter(tool => {
    const status = toolStatus(tool, available)
    if (status === 'inaccessible') warnings.push(`${tool} is on PATH but inaccessible in this terminal. Check access in your normal terminal before applying.`)
    if (status === 'missing') warnings.push(`Install ${tool} before applying this plan.`)
    return status !== 'found'
  })
  if (!github.variables.LAB_DOMAIN) {
    gaps.push('Set GitHub repository variable LAB_DOMAIN to ' + domain)
    displayGaps.push(copy.planPinDomain(domain))
  }
  if (lab.sync) {
    const line = 'Update local config/domain to ' + domain + ' (left uncommitted)'
    gaps.push(line)
    displayGaps.push(line)
  }
  const needsKey = !isLive(lab) || !vault.get('recovery', 'public-key')
  if (!env.get('ACME_TERMS')) prepare.push(setupCopy.agreement)
  if (!vault.get('github', 'actions-token') || staleToken(journal) || groups.has('github'))
    prepare.push(setupCopy.github)
  if (groups.has('tailscale') || (!groups.size && (lab.review || tenant.needsKey(journal, env, lab.stage)))) {
    prepare.push(setupCopy.tailscale)
    const action = 'Check Tailscale tags, network and root SSH access' +
      (tenant.sso ? ', MagicDNS and HTTPS for sign-in' : '') + (lab.stage ? ' and staging permissions' : '')
    if (!groups.size) {
      displayGaps.push(copy.planTailscalePolicy(tenant.sso, !!lab.stage))
      gaps.push(action)
    }
  }
  if (newClients.length) {
    const purposes = new Intl.ListFormat('en').format(newClients)
    prepare.push(setupCopy.google(purposes, newClients.length))
  }
  if (needed.includes('openssl')) prepare.push(toolStatus('lego', available) === 'found' ?
    'Automatic staging HTTPS via lego, or a matching PEM certificate chain and key' :
    'A staging certificate chain and matching private key (PEM), or install lego for automatic issuance')
  const newVaults = lab.vaults.filter(v => !v.id)
  for (const v of newVaults) gaps.push('Create 1Password vault ' + v.name)
  if (cf.missing.length) {
    const line = 'Create private Cloudflare R2 buckets  ' + cf.missing.join(', ')
    gaps.push(line)
    displayGaps.push(copy.planCreateBuckets(cf.missing))
  }
  for (const [target, v, schema] of targets) {
    const absent = missing(v, schema)
    if (absent.length) {
      gaps.push('Add to ' + v.name + '  ' + absent.join(', '))
      const labels = [...new Set(absent.map(path => copy.planItemLabel(path.split('/')[0], target !== env)))]
      displayGaps.push(v.id ? copy.planUpdateLabVault(v.name, labels) : copy.planCreateLabVault(v.name))
    }
    if (!target.exists || target.policyMissing) {
      const line = 'Restrict GitHub ' + target.name + ' environment to the main branch'
      gaps.push(line)
      displayGaps.push(copy.planProtectEnvironment(target.name))
    }
    const keys = federation[target.name].slice(0, 2)
    if (stable(journal.state.trust?.[target.name]) !== stable(trustBinding(target))) {
      const line = 'Let GitHub ' + target.name + ' sign in to Tailscale (uses a 1-day API key)'
      gaps.push(line)
      displayGaps.push(copy.planTailscaleTrust(target.name))
    }
    const secrets = target === env ? ['OP_SERVICE_ACCOUNT_TOKEN'] : ['STAGING_DENIED_FILE', 'STAGING_VAULT_TOKEN']
    keys.push(...(target === env ? ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ZONE_ID', 'PLATFORM_TAILNET', 'ACME_TERMS',
      'RECOVERY_VAULT_ID', 'OP_VAULT'] : ['STAGING_DRIVE_ACCOUNT', 'STAGING_DRIVE_CLIENT_ID', 'STAGING_VIP', 'STAGING_VAULT']))
    const missingVars = keys.filter(key => !target.get(key))
    const missingSecrets = secrets.filter(key => !target.secrets[key])
    for (const key of missingVars) gaps.push(`Set ${target.name} variable ${key}`)
    for (const key of missingSecrets) gaps.push(`Set ${target.name} secret ${key}`)
    if (missingVars.length || missingSecrets.length) {
      displayGaps.push(copy.planSaveGithubEnv(target.name))
    }
    if (target === env && env.secrets.OP_SERVICE_ACCOUNT_TOKEN && !env.get('RECOVERY_VAULT_ID')) {
      const line = 'Replace the production 1Password service account to include the recovery vault'
      gaps.push(line)
      displayGaps.push(copy.planUpgradeServiceAccount(target.name, lab.recovery.name))
      prepare.push(setupCopy.oldAccount)
    }
    if (journal.state['account-' + target.name]?.pending) {
      const line = 'Finish the pending ' + target.name + ' service account handoff'
      gaps.push(line)
      displayGaps.push(copy.planFinishServiceAccount(target.name))
    }
  }
  if (!lab.recovery.id) displayGaps.push(copy.planCreateRecoveryVault(lab.recovery.name))
  else if (needsKey && gaps.length) displayGaps.push(copy.planCheckRecoveryKey)
  if (!journal.state.binding) {
    gaps.push('Save lab account bindings in ' + vault.name)
    if (vault.id) displayGaps.push(copy.planSaveBindings(vault.name))
  }
  if (groups.has('cloudflare') || !vault.get('cloudflare', 'api-token'))
    warnings.push('Cloudflare deploy token has account-wide Workers and R2 edit access, including bucket deletion. Terraform is limited to homelab-state.')
  if (groups.has('cloudflare') || !vault.get('dashboards', 'dns-token'))
    warnings.push(`The management and backup VMs use Cloudflare to renew HTTPS certificates for home.${domain} and backup.${domain}. ` +
      `If either VM is compromised, its token could be used to change any DNS record in ${domain}.`)
  if (groups.size || gaps.length)
    warnings.push('GitHub gets read access to ' + vault.name + ' and read/write access to ' + lab.recovery.name + '.')
  const pending = journal.state.rotation
  const effects = [
    ...(groups.size ? ['Create and verify replacement credentials, then retire old managed tokens.'] : [
      'Apply the missing settings above, prompt for any required browser approvals and verify access.' +
        (needsKey ? ' 1Password generates and keeps the LAN recovery key.' : ''),
    ]),
    ...(!groups.size || groups.has('drive') ? ['Verify Google Drive accounts and available storage.' +
      (newClients.length ? ' Open Google Personal mode and import each new client from Downloads or a file you choose.' :
        groups.has('drive') ? ' Sign in again with the original Google accounts.' : '') +
      (lab.stage ? ' Check staging isolation with a private Drive marker.' : '')] : []),
    ...(lab.stage && (!groups.size || groups.has('staging') || groups.has('certificate')) ?
      ['Configure staging Tailscale service, DNS and HTTPS certificate.'] : []),
    'Save progress in 1Password and run protected GitHub credential checks.',
    ...(active && lab.fleet ? ['Run Deploy on main to roll out updated credentials to active hosts.'] : []),
  ]
  const data = { repo: github.repo, domain, tailnet: tenant.suffix, active, gaps, warnings, effects, prerequisites, prepare,
    vaults: lab.vaults.map(v => ({ name: v.name, action: v.id ? 'reuse' : 'create' })),
    rotate: [...groups].sort(), resume: pending ? resumeCommand(pending, github.repo) : null }

  const parts: string[] = [
    heading(groups.size ? copy.planRotateTitle : copy.planTitle),
    fields({
      Repository: github.repo,
      Domain: domain,
      Tailnet: tenant.suffix,
      Vaults: data.vaults.map(v => `${v.name} (${v.action})`).join(', '),
      Dashboards: `https://home.${domain}, https://backup.${domain}`,
      Enrollment: 'https://enroll.' + domain + '/status',
      ...(lab.stage && { Staging: 'https://backup.staging.' + domain }),
      Deployments: active ? badge('enabled', 'good') : badge('off', 'muted'),
    }),
  ]
  if (data.resume) {
    parts.push(section('Unfinished rotation', [
      '  Resume the saved rotation instead of starting a new one',
      '  ' + data.resume,
    ]))
  }
  if (groups.size) {
    parts.push(section('Groups to rotate', data.rotate.map(g => `  • ${g.padEnd(12)} ${groupDescriptions[g] ?? g}`)))
    if (active && lab.fleet) parts.push('Verifies new credentials on main, runs Deploy to roll them out, then retires old managed tokens.')
  } else if (displayGaps.length) {
    parts.push(section(copy.planAutomatedHeading, displayGaps.map(g => '  • ' + g)))
  } else {
    parts.push(badge(copy.planAlreadyReady, 'good').text)
  }
  if (warnings.length) parts.push(section(copy.planPermissionsHeading, warnings.map(w => '  ! ' + w)))
  if (prepare.length) parts.push(section(copy.planManualHeading, prepare.map(e => '  • ' + e)))
  return { data, text: parts.join('\n\n') }
}

async function checkEnrollment(lab: Setup) {
  const reason = 'Check the deployed enrollment Worker and finish pending enrollments before rotating credentials.'
  const current = await lab.github.api('contents/hosts.json?ref=main')
  check(current?.encoding === 'base64' && current.type === 'file' && typeof current.content === 'string',
    'GitHub did not return hosts.json on main as a base64 file. ' + reason)
  const desired = decode(Buffer.from(current.content, 'base64').toString('utf8'), reason)
  const { hosts } = await lab.io.request('enroll.' + lab.domain, '/hosts',
    { bearer: lab.vault.get('deploy-token', 'password'), reason })
  check(desired && typeof desired === 'object' && !Array.isArray(desired), 'Expected an object in hosts.json on main. ' + reason)
  check(hosts && typeof hosts === 'object' && !Array.isArray(hosts), 'The Worker returned no host inventory. ' + reason)
  const problems = []
  for (const [name, config] of Object.entries(desired as Record<string, Data>)) {
    const host = hosts[name]
    if (!host) { problems.push(name + ' has no enrollment record.'); continue }
    if (host.name !== name) problems.push(name + ' has a different registered name.')
    if (!host.address) problems.push(name + ' has no tailnet address.')
    if (host.state !== 'verified') problems.push(name + ' is ' +
      (['joined', 'registered', 'answered'].includes(host.state) ? host.state : 'unverified') + '.')
    if (!Number.isSafeInteger(config?.generation) || host.generation !== config.generation)
      problems.push(name + ' has a different or missing install generation.')
  }
  check(!problems.length, reason + '\n' + problems.join('\n'))
}

async function validate(lab: Setup, gaps: string[]) {
  const { targets, github, domain, journal, groups, active, recovery, vault, cf, env, fleet, io } = lab
  for (const [target, v, schema] of targets) {
    const raw = v.get(metadata, 'homelab-check')
    check(raw || !journal.state.checks?.[target.name]?.passed, 'Restore the missing ' + target.name + ' verification record from 1Password.')
    if (!raw) continue
    const proof = decode(raw, 'Invalid credential verification record.')
    // A move keeps the old result until the new repository has its own.
    if (journal.state.moved?.from && proof.repo === journal.state.moved.from) continue
    check(proof.repo === github.repo && proof.vault === v.id && (proof.domain ?? domain) === domain &&
      proof.environment === target.name, 'The verification record belongs to a different lab.')
    for (const [title, [id]] of Object.entries(proof.items as Record<string, [string, number]>))
      check(!Object.hasOwn(schema, title) || (v.items[title]?.id === id && !missing(v, { [title]: schema[title] }).length),
        `Restore the original ${target.name} ${title} item and fields from 1Password history.`)
  }
  if (groups.size) check(!gaps.length && journal.state.binding, 'Run homelab init to finish setup before rotating credentials.')
  if (active) check(recovery.id && vault.id && !cf.missing.length && env.get('RECOVERY_VAULT_ID'),
    'Production is enabled. Restore the original vault and bucket bindings before running setup.')
  // Collect only local validation errors from the already approved batch.
  // Never continue on to a provider after an access failure or invalid binding.
  const problems = new Set<string>()
  const inspectValue = async (validate: () => unknown, context = '') => {
    try { await validate() }
    catch (error) {
      if (!(error instanceof Stop) || error.code !== 'failed') throw error
      problems.add(context + error.message)
    }
  }
  if (!groups.size || groups.has('drive'))
    savedDriveProjects(vault, lab.test, lab.stage, error => problems.add(error.message))
  for (const [title, label] of [['dashboards', 'owner'], ['dashboards', 'email'], ['monitoring', 'email']]) {
    const address = vault.get(title, label)
    if (address && !(label === 'owner' ? isLogin : (value: string) => email.test(value))(address)) problems.add('Check the ' + (label === 'owner' ? 'Tailscale login' : 'email address') + ' in ' + title + '/' + label + ' in 1Password.')
  }
  for (const [slot, [title, keys]] of Object.entries(cfSlots)) await inspectValue(() => {
    const { existing } = savedCredential(vault, slot, title, keys)
    if (groups.has('cloudflare') || !existing[0]) cf.policies(slot)
  })
  const key = vault.get('recovery', 'public-key'), seed = vault.get('installer', 'otp')
  if (key) await inspectValue(() => verifyKey(io, key), 'Check recovery/public-key. ')
  if (seed && !otp.test(seed)) problems.add('Check the existing installer OTP in 1Password (installer/otp).')
  if (env.get('ACME_TERMS') && !terms.test(env.get('ACME_TERMS'))) problems.add('Check the accepted Let’s Encrypt agreement.')
  const clients: [string, string][] = []
  for (const [slot, [title]] of Object.entries(tsSlots)) await inspectValue(() => {
    const { existing: [client, secret] } = savedCredential(vault, slot, title, clientFields)
    if (client && !groups.has('tailscale')) clients.push([client, secret])
  })
  if (problems.size) throw new Stop([...problems].join('\n'), 'invalid_settings', 1, {
    resolution: 'Fix the items listed above in 1Password. Check item history before replacing any existing credential.',
    effect: 'Nothing was changed. Retrying checks accounts and 1Password again.',
    retry: 'homelab credentials status --repo ' + lab.github.repo + (lab.stage ? ' --staging' : ''),
  })
  if (groups.size || active) check(await cf.published() === active,
    'Production status and the published enrollment Worker disagree. Reconcile them before rotating.')
  if (active && fleet && !journal.state.rotation) await checkEnrollment(lab)
  await io.stage('Checking saved Tailscale clients...', async () => {
    for (const [client, secret] of clients) await verifyClient(io, client, secret)
  })
}

const isLive = (lab: Setup) => lab.active || !!lab.journal.state.activation

async function reconcile(lab: Setup) {
  const { io, github, domain, previous, sync, vaults, journal, env, stage, tenant, cf, vault, recovery, test, groups, fleet } = lab
  const init = !groups.size
  const flags = ' --repo ' + github.repo + (stage ? ' --staging' : '')
  const afterWritesHint = init
    ? `Stopped. Earlier changes are saved in 1Password. Run homelab init${flags} to resume.`
    : `Stopped. Earlier rotation changes are saved. Run homelab credentials status${flags} for the resume command.`
  const rotation = init ? undefined : await journal.begin([...groups].sort(), !!stage)
  if (rotation) io.cancelHint = afterWritesHint
  if (init) {
    const saveOwner = await collectOwner(vault, recovery, isLive(lab), tenant, env)
    if (sync && previous !== undefined) await checkCheckout(io, previous)
    io.cancelHint = afterWritesHint
    await io.stage('Saving base settings in 1Password and GitHub...', async () => {
      if (lab.disabled.length) await github.enableWorkflows(lab.disabled)
      await github.pinDomain(domain)
      if (sync && previous !== undefined) await saveDomain(io, previous, domain)
      for (const v of vaults) await v.create()
      Object.assign(journal.state.binding ??= {}, lab.identity())
      await journal.save()
      await env.prepare()
      await stage?.prepare()
      await saveOwner()
    })
    io.success('Saved base settings, vaults and GitHub environments')
  }
  if (init || groups.has('access') || groups.has('github')) await generate(journal, github, rotation)
  if (init || groups.has('cloudflare')) {
    const spin = io.spin('Configuring Cloudflare R2 buckets and API tokens...')
    try { await cf.apply(journal, env, !init); spin.done('Cloudflare configured') }
    catch (err) { spin.fail('Cloudflare setup stopped'); throw err }
  }
  if (init || groups.has('tailscale')) {
    await tenant.apply(journal, env, stage, !init, lab.review)
    io.success('Tailscale trust and join-key clients ready')
  }
  if (init || groups.has('drive')) {
    await drive(journal, lab.protectBackup, test, stage, rotation?.id)
    io.success('Google Drive backup connections verified')
  }
  if (stage && test && (init || groups.has('staging') || groups.has('certificate'))) {
    await staging(test, vault, stage, tenant, cf.zone, domain, env.get('ACME_TERMS'), rotation)
    io.success('Staging service, DNS and HTTPS certificate ready')
  }
  if (init || groups.has('vault')) {
    if (stage && test) {
      if (init) await stage.setVariable('STAGING_VAULT', test.name)
      await stage.linkVault(journal, test, undefined, !init)
    }
    if (init) await env.setVariable('OP_VAULT', vault.name)
    await env.linkVault(journal, vault, recovery, !init)
    if (init) await env.setVariable('RECOVERY_VAULT_ID', recovery.id!)
    io.success('1Password service accounts linked to GitHub')
  }
  const absent = [...missing(vault, production).map(path => 'production/' + path),
    ...(test ? missing(test, trial).map(path => 'staging/' + path) : [])]
  check(!absent.length, 'Missing required entries after setup\n' + absent.join('\n') +
    '\nRun homelab credentials status' + flags + ' to review remaining changes.')
  if (init || fleet) await verifyBinding(journal, env, vault, production, recovery)
  if (stage && test) await verifyBinding(journal, stage, test, trial)
  if (rotation && lab.active && fleet) {
    await workflow(journal, github, rotation.deployment ??= {}, 'deploy', 'Credential rollout', { credential_rotation: rotation.id })
    check(rotation.deployment.passed, 'Deployment verification is still pending.')
  }
  if (groups.has('cloudflare')) await cf.finalize(journal)
  if (groups.has('tailscale')) await tenant.finalize(journal)
  if (rotation && groups.has('github') && !rotation.pat) {
    io.guide('https://github.com/settings/personal-access-tokens',
      'The new GitHub dispatch token passed verification. Open GitHub and revoke only the old enrollment token.',
      'Retire old GitHub token')
    await io.confirm('Have you revoked the old GitHub dispatch token?', { active: 'Yes, revoked', inactive: 'Not yet' })
    rotation.pat = true
    await journal.save()
  }
  await accounts(journal, lab.targets.map(([env]) => env))
  if (init) await finishMove(journal, github.repo)
  if (rotation) {
    try { await journal.finish() }
    catch (error) {
      if (!(error instanceof Stop)) throw error
      io.diagnostics.capture('Confirm the final rotation receipt', error)
      throw new Stop('Could not confirm the final rotation record in 1Password. Do not start a new rotation.', 'unconfirmed', 1, {
        resolution: 'Check 1Password access and run the resume command below.',
        effect: 'If the final record already saved, resuming makes no extra changes.',
        retry: resumeCommand(rotation, github.repo),
      })
    }
  }
}

export async function credentials(io: IO, opts: Options, available = executable): Promise<Result> {
  if (!opts.preview && !io.interactive && !(opts.rotating && io.yes))
    throw new Stop('Review the plan before applying changes.', 'input_required', 3, {
      resolution: 'Run a preview first, then continue in a private interactive terminal.',
      effect: 'A preview asks for cloud account and lab vault access separately and makes no changes.',
      retry: opts.retry + ' --dry-run' + (io.json ? ' --json' : ' --no-input'),
    })
  let target = opts.name ? undefined : await selection(io, opts.repo)
  let started: Started | undefined, approved: Move | undefined
  if (opts.command === 'init' && (!target ||
      (io.interactive && target.local && target.repo.toLowerCase() === source.toLowerCase()))) {
    let requested: string | undefined, move: Move | undefined
    const choice = await start(io, { ...opts, command: 'init',
      before: async repo => { ({ domain: requested, move } = await checkDestination(io, opts, repo)) } }, available)
    if ('result' in choice) return choice.result
    // Those approvals already covered the same accounts, domain and vaults.
    if (requested) opts = { ...opts, requested, providers: true, vaults: true }
    started = choice
    approved = move
    target = choice.target
    if (!choice.saved || process.env.HOMELAB_REPO) {
      const next = { ...opts, repo: target.repo, name: undefined }
      opts = { ...next, retry: applyCommand(next) + (opts.preview ? ' --dry-run' : '') }
    }
  }
  if (!target) throw new Stop(copy.missingRepoError, 'input_required', 3)
  if (!started?.created) await io.working('Checking local setup tools...', () => requireTools(io, available, opts.preview))
  const lab = await inspect(io, opts, target, started, approved)
  if (opts.resume && !lab.journal.state.rotation)
    return { data: { repo: lab.github.repo, domain: lab.domain, rotated: [], alreadyFinished: true },
      text: 'This rotation already finished. No changes were made.' }
  const result = plan(lab, available)
  await validate(lab, result.data.gaps)
  if (opts.command === 'activate') {
    check(!result.data.gaps.length, ['Finish homelab init before activation.', ...result.data.gaps].join('\n'))
    return activate(lab.journal, lab.env, lab.domain, lab.cf, opts.preview)
  }
  if (opts.command === 'preflight') {
    check(!lab.active && lab.env.get('LAB_ENABLED') !== 'true', 'Preflight is for a new lab. Live deployments are already enabled.')
    check(!lab.journal.state.rotation, 'Finish the credential rotation before running preflight.')
    check(!result.data.gaps.length && !lab.tenant.needsKey(lab.journal, lab.env),
      ['Finish homelab init before starting preflight.', ...result.data.gaps].join('\n'))
    return preflight(lab.journal, lab.env, lab.domain, opts.preview)
  }
  if (opts.preview) {
    const nextCmd = result.data.resume ?? applyCommand(opts)
    const suffix = opts.rotating
      ? `\n\nPreview only. Run ${nextCmd} when ready to apply.`
      : result.data.gaps.length
        ? `\n\nPreview only. Run ${nextCmd} when ready to apply.`
        : ''
    return { ...result, text: result.text + suffix }
  }
  io.log(result.text)
  await io.working('Checking required tools...', () => requireTools(io, available, false, result.data.prerequisites))
  if (lab.groups.size) {
    const action = lab.journal.state.rotation ? 'Resume this rotation' : 'Start this rotation'
    await io.confirm(action + ' and retire old managed tokens after verification?', {
      allowYes: true, active: 'Yes, rotate', inactive: 'No, cancel',
    })
    if (!io.interactive && [...lab.groups].some(g => ['tailscale', 'github', 'certificate', 'drive', 'vault'].includes(g)))
      throw new Stop('This rotation requires interactive browser or owner confirmation. Run it in a private interactive terminal.', 'input_required', 3)
  } else {
    await io.confirm('Apply these changes and verify access in GitHub?', {
      active: 'Yes, apply', inactive: 'No, cancel',
    })
  }
  let finished = false
  try {
    await reconcile(lab)
    await lab.tenant.cleanupKey()
    finished = true
  } finally {
    io.cancelHint = undefined
    if (lab.tenant.token && (!finished || lab.groups.size > 0))
      io.warn(setupCopy.revoke)
  }
  if (lab.groups.size) {
    return {
      data: { repo: lab.github.repo, domain: lab.domain, rotated: result.data.rotate, verified: true },
      text: heading('Rotation complete for ' + lab.domain, 'Rotated  ' + result.data.rotate.join(', ')) +
        '\n\nAll updated credentials passed verification.',
    }
  }
  const steps = [
    ...(lab.tenant.token ? [setupCopy.revoke] : []),
    ...(lab.sync ? [preflightCopy.domain] : []),
    ...(!lab.active ? [`For an empty inventory, run homelab host add NAME --repo ${lab.github.repo} and review the pull request before merging.`, preflightCopy.next(lab.github.repo)] : []),
  ]
  const summary = [
    heading('Setup complete for ' + lab.domain, lab.active ? 'Deployments enabled' : 'Deployments stay off until you approve homelab activate.'),
    ...(steps.length ? [section('Next steps', steps.map((s, i) => `  ${i + 1}. ${s}`))] : []),
  ].join('\n\n')
  return { data: { repo: lab.github.repo, domain: lab.domain, rotated: result.data.rotate, verified: true }, text: summary }
}
