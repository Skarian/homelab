import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, decode, domainPattern, executable, hex, IO, readDomain, sha256, Stop, usage, type Data } from '../io.mts'
import { Environment, GitHub } from '../github.mts'
import { rotationGroups } from '../commands.mts'
import { requireTools, reviewReads, toolStatus } from '../doctor.mts'
import { signIns } from '../sessions.mts'
import { fields, type Result } from '../output.mts'
import { dedicated, Journal, metadata, op, stable, Vault } from '../vault.mts'
import { chooseDomain, Cloudflare, slots as cfSlots } from './cloudflare.mts'
import { clientFields, federation, slots as tsSlots, Tailnet, verifyClient } from './tailnet.mts'
import { collectOwner, email, generate, otp, terms, verifyKey } from './access.mts'
import { drive, savedDriveProjects } from './drive.mts'
import { savedCredential } from './issuance.mts'
import { staging } from './staging.mts'
import { production, trial, type Schema } from './proof.mts'
import { accounts, verifyBinding, workflow } from './rollout.mts'

const legacyStage = 'homelab-staging'
const rotationId = /^[a-f0-9]{32}$/
const missing = (v: Vault, schema: Schema) => Object.entries(schema).flatMap(([title, keys]) =>
  keys.filter(key => !v.get(title, key)).map(key => title + '/' + key))

export function options(command: string, args: Data, parts: string[]) {
  const rotating = command === 'credentials rotate'
  usage(!args.all || !parts.length, 'Use --all or explicit credential groups.')
  const groups = args.all ? ['all'] : parts
  usage(!args.resume || (rotating && rotationId.test(args.resume) && !groups.length),
    'Use the --resume ID from credentials status without --all or credential groups.')
  usage(groups.every(group => rotationGroups.includes(group) || (groups.length === 1 && ['all', 'routine'].includes(group))),
    'Use routine, --all or named groups. See homelab credentials rotate --help.')
  usage(!args.domain || domainPattern.test(args.domain), 'Check the selected domain.')
  const retry = ['homelab', command, ...parts, ...(args.all ? ['--all'] : []), ...(args.staging ? ['--staging'] : []),
    ...(args.resume ? ['--resume', args.resume] : []),
    ...(args.domain ? ['--domain', args.domain] : []), ...(args['dry-run'] ? ['--dry-run'] : [])].join(' ')
  return { command, retry, resume: args.resume as string | undefined,
    providers: !!args['allow-providers'], vaults: !!args['allow-vaults'],
    rotating, groups, stage: !!args.staging || groups.some(g => ['staging', 'certificate'].includes(g)),
    requested: args.domain as string | undefined, preview: !!args['dry-run'] || command === 'credentials status' }
}

type Options = ReturnType<typeof options>

async function selectDomain(env: Environment, stage: Environment | undefined, local: string, opts: Options) {
  const gh = env.github
  const pins = new Set([gh.variables.LAB_DOMAIN, env.get('LAB_DOMAIN'), stage?.get('LAB_DOMAIN')].filter(Boolean))
  check(pins.size <= 1, 'GitHub LAB_DOMAIN differs between the repository and environments.')
  const legacy = opts.rotating || gh.variables.LAB_ENABLED === 'true' ||
    ['CLOUDFLARE_ZONE_ID', 'OP_VAULT', 'RECOVERY_VAULT_ID'].some(key => env.get(key)) ||
    env.secrets.OP_SERVICE_ACCOUNT_TOKEN || stage?.secrets.STAGING_VAULT_TOKEN
  if (!pins.size && !legacy) return chooseDomain(gh.io, opts.requested)
  const domain = [...pins][0] || local
  check(domainPattern.test(domain) && (!opts.requested || domain === opts.requested),
    'Check the existing domain binding. Setup cannot change labs.')
  return { domain, zone: undefined }
}

function checkCheckout(io: IO, previous: string) {
  check(readDomain(io.cwd) === previous &&
    !io.run('git', ['--no-optional-locks', 'status', '--porcelain', '--', 'config/domain']),
    'Local config/domain has changes. Keep or resolve them before running setup again.')
}

export function saveDomain(io: IO, previous: string, domain: string) {
  const path = join(io.cwd, 'config/domain')
  const temp = path + '.' + hex(12)
  writeFileSync(temp, domain + '\n', { flag: 'wx' })
  try {
    checkCheckout(io, previous)
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

async function inspect(io: IO, opts: Options) {
  const repo = io.checkout()
  const previous = readDomain(io.cwd)
  const environments = opts.stage ? 'production and staging' : 'production'
  await reviewReads(io, 'providers', [
    `Find the lab domain and existing resources for ${repo} (${environments}).`,
    '• Read GitHub ownership, variables, environment rules and secret names.',
    '• Check Cloudflare sign-in, zones, permissions and R2 buckets. Read local Tailscale status.',
    'No 1Password access, automatic sign-ins or configuration changes in this step.',
  ].join('\n'), opts.providers, opts.retry)
  signIns.cf(io)
  const github = new GitHub(io, repo).inspect()
  const env = new Environment(github, 'production')
  const stage = opts.stage ? new Environment(github, 'staging') : undefined
  const { domain, zone } = await selectDomain(env, stage, previous.trim(), opts)
  const cf = new Cloudflare(domain, env)
  check(!zone || zone === cf.zone, 'The Cloudflare zone changed. Rerun homelab credentials status.')
  const tenant = new Tailnet(io, env)
  const sync = previous.replace(/\r?\n$/, '') !== domain
  if (sync) {
    check(!opts.rotating, 'Run homelab init to synchronize config/domain before rotating.')
    checkCheckout(io, previous)
  }
  const name = dedicated(env.get('OP_VAULT') || domain)
  const configuredStage = stage?.get('STAGING_VAULT')
  const stageLabel = stage && (configuredStage ? dedicated(configuredStage) :
    `the staging vault pinned for ${domain} or ${stage.secrets.STAGING_VAULT_TOKEN ? legacyStage : domain + '-staging'}`)
  const recoveryId = env.get('RECOVERY_VAULT_ID')
  await reviewReads(io, 'vaults', [
    `Find missing credentials for ${domain}. 1Password may ask you to authorize this terminal.`,
    '• List accessible vault names and IDs. Check recovery vault identity only.',
    `• List item metadata including archives in ${name}${stageLabel ? ' and ' + stageLabel : ''}. Read only managed lab items, including secrets, into memory.`,
    '• Test stored Tailscale clients for short-lived access tokens and validate the recovery public key.',
    '• Check GitHub workflows and, when applicable, the Worker and enrollment state.',
    'No setup changes or workflow runs in this step.',
  ].join('\n'), opts.vaults, opts.retry + ' --allow-providers')
  if (!env.secrets.OP_SERVICE_ACCOUNT_TOKEN) {
    const account = signIns.op(io).email
    io.log('1Password  ' + (email.test(account) ? account : 'Check your selected op account'))
  }
  const list: Data[] = op(io, ['vault', 'list'])
  const byId = (id: string) => {
    const matches = list.filter(v => v.id === id)
    check(matches.length === 1, 'A configured vault is inaccessible. Restore access before continuing.')
    return matches[0].name
  }
  const recovery = new Vault(io, recoveryId ? byId(recoveryId) : domain + '-recovery', list, [])
  // Vault construction with managed titles reads items immediately. Resolve
  // recovery first so even a mistaken binding cannot enumerate its contents.
  const separate = (candidate: string, other: string) =>
    check(candidate.toLowerCase() !== other.toLowerCase(), 'Use distinct vaults.')
  separate(name, recovery.name)
  if (configuredStage) separate(name, configuredStage)
  for (const selected of [name, recovery.name])
    check(![legacyStage, domain + '-staging'].includes(selected.toLowerCase()), 'The staging vault cannot be used for production.')
  const vault = new Vault(io, name, list, [...Object.keys(production), metadata])
  const journal = new Journal(vault, github.repo, domain)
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
    const reason = 'The configured staging vault is inaccessible. Restore access.'
    check(!pinned || selected === pinned, reason)
    test = new Vault(io, selected, list, [...Object.keys(trial), metadata])
    check(!existing || test.id, reason)
  }
  const vaults = test ? [vault, recovery, test] : [vault, recovery]
  check(vault.id || !(env.get('OP_VAULT') || env.secrets.OP_SERVICE_ACCOUNT_TOKEN),
    'Configured lab vault is missing. Check the selected 1Password account.')
  const identity = () => ({ account: cf.account, zone: cf.zone, tailnet: tenant.suffix,
    lab: vault.id, recovery: recovery.id, ...(test && { staging: test.id }) })
  for (const [key, value] of Object.entries(identity()))
    check(!Object.hasOwn(binding, key) || binding[key] === value, 'Restore the original ' + key + ' for this lab.')
  const active = github.variables.LAB_ENABLED === 'true'
  const targets: [Environment, Vault, Schema][] = [[env, vault, production]]
  if (stage && test) targets.push([stage, test, trial])
  const conflicts = targets.flatMap(([target, v, schema]) =>
    v.duplicates(schema).map(path => target.name + '/' + path))
  if (conflicts.length) throw new Stop('Multiple 1Password fields match ' + conflicts.join(', ') + '.', 'ambiguous_field', 1, {
    resolution: 'Check the listed items in 1Password. Each field must match only once by label or ID across all sections. Keep the intended field and rename conflicting labels.',
    effect: 'No changes made. Setup cannot safely choose a credential.',
    retry: 'homelab credentials status' + (stage ? ' --staging' : ''),
  })
  if (opts.resume) {
    const saved = journal.state.rotation ?? journal.state.last
    check(saved && resumeId(saved) === opts.resume && saved.staging === opts.stage,
      'No matching rotation. Check credentials status and the staging choice. No changes made.')
  }
  const groups = opts.resume && !journal.state.rotation ? new Set<string>() : selectGroups(opts, active, journal.state.rotation)
  const fleet = [...groups].some(g => !['staging', 'certificate'].includes(g))
  return { io, github, env, stage, previous, sync, domain, cf, tenant, vault, recovery, test, vaults,
    journal, identity, active, targets, groups, fleet }
}

type Setup = Awaited<ReturnType<typeof inspect>>

export function selectGroups(opts: Options, active: boolean, pending?: Data): Set<string> {
  const selected = new Set<string>()
  if (opts.command === 'credentials status') return selected
  if (!opts.rotating) {
    check(!pending, 'Finish the pending homelab credentials rotate before setup.')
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
    'Platform logins are issued by Deploy after activation. There is no offline platform rotation.')
  check(!pending || (stable(pending.groups) === stable([...selected].sort()) && pending.staging === opts.stage),
    'Resume the pending rotation with the same groups and staging selection.')
  return selected
}

function resumeId(rotation: Data) {
  // The internal operation ID is also stored in concealed Login fields.
  // Use a separate public reference for retries. It grants no authority.
  check(typeof rotation.id === 'string' && rotationId.test(rotation.id), 'Invalid rotation receipt. Check vault history.')
  return sha256('homelab resume ' + rotation.id).slice(0, 32)
}

function resumeCommand(rotation: Data) {
  return 'homelab credentials rotate --resume ' + resumeId(rotation) + (rotation.staging ? ' --staging' : '')
}

function plan(lab: Setup, available: typeof executable) {
  const { github, env, domain, cf, active, vault, journal, targets, groups, tenant } = lab
  const gaps: string[] = [], warnings: string[] = []
  const needed: string[] = [], prepare: string[] = []
  const newClients = targets.reduce((count, [, v, schema]) => count + Object.keys(schema)
    .filter(title => schema[title].includes('rclone-config') && !v.get(title, 'rclone-config')).length, 0)
  if (groups.has('drive') || newClients) needed.push('rclone')
  if (lab.test && (groups.has('certificate') || missing(lab.test, { tls: trial.tls }).length)) needed.push('openssl')
  const prerequisites = needed.filter(tool => {
    const status = toolStatus(tool, available)
    if (status === 'inaccessible') warnings.push(tool + ' is on PATH but inaccessible. Check access in the owner’s terminal before applying.')
    if (status === 'missing') warnings.push('Needed to apply this plan only  ' + tool +
      '. Check PATH and ask the owner before installing software.')
    return status !== 'found'
  })
  if (!github.variables.LAB_DOMAIN) gaps.push('Set GitHub repository variable LAB_DOMAIN to ' + domain)
  if (lab.sync) gaps.push('Update local config/domain to ' + domain + ' without committing or pushing')
  const needsKey = !vault.get('recovery', 'public-key')
  if (needsKey)
    prepare.push('Have a recovery SSH public key (.pub) ready. Setup checks it before making changes. Keep its private key on your device.')
  if (!vault.get('github', 'actions-token') || groups.has('github'))
    prepare.push('Generate a fine-grained GitHub token for this repository when prompted. Setup tests Actions write access with a skipped run.')
  if (newClients) prepare.push(`Choose ${newClients} Google Desktop client JSON file${newClients === 1 ? '' : 's'} outside Git. Use a separate Google Cloud project per client. One Google account is fine.`)
  if (needed.includes('openssl')) prepare.push(toolStatus('lego', available) === 'found' ?
    'Choose automatic staging certificate issuance with lego or import a matching certificate and private key.' :
    'Have a staging certificate chain and matching private key ready to import, or ask before installing lego for automatic issuance.')
  for (const v of lab.vaults) if (!v.id) gaps.push('Create vault ' + v.name)
  if (cf.missing.length) gaps.push('Create private R2 buckets  ' + cf.missing.join(', '))
  for (const [target, v, schema] of targets) {
    const absent = missing(v, schema)
    if (absent.length) gaps.push('Fill ' + v.name + '  ' + absent.join(', '))
    if (!target.exists || target.policyMissing) gaps.push('Configure GitHub ' + target.name + ' for main only')
    const keys = federation[target.name].slice(0, 2)
    if (stable(journal.state.trust?.[target.name]) !== stable(keys.map(k => target.get(k))))
      gaps.push('Verify Tailscale federation for ' + target.name + ' with a temporary admin grant')
    const secrets = target === env ? ['OP_SERVICE_ACCOUNT_TOKEN'] : ['STAGING_DENIED_FILE', 'STAGING_VAULT_TOKEN']
    keys.push(...(target === env ? ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ZONE_ID', 'PLATFORM_TAILNET', 'ACME_TERMS',
      'RECOVERY_VAULT_ID', 'OP_VAULT'] : ['STAGING_DRIVE_ACCOUNT', 'STAGING_DRIVE_CLIENT_ID', 'STAGING_VIP', 'STAGING_VAULT']))
    for (const key of keys) if (!target.get(key)) gaps.push(`Set ${target.name} variable ${key}`)
    for (const key of secrets) if (!target.secrets[key]) gaps.push(`Set ${target.name} secret ${key}`)
    if (target === env && env.secrets.OP_SERVICE_ACCOUNT_TOKEN && !env.get('RECOVERY_VAULT_ID'))
      gaps.push('Replace the current production service account to add recovery vault access')
    if (journal.state['account-' + target.name]?.pending) gaps.push('Resume the ' + target.name + ' service account handoff')
  }
  if (!journal.state.binding) gaps.push('Pin provider identities in the existing lab vault')
  if (groups.has('cloudflare') || !vault.get('cloudflare', 'api-token'))
    warnings.push('Wrangler has account-wide Workers and R2 edit access, including bucket deletion. Terraform is limited to homelab-state objects.')
  if (groups.has('cloudflare') || !vault.get('dashboards', 'dns-token'))
    warnings.push('DNS editing for dashboard renewal covers the entire ' + domain + ' zone.')
  if (groups.size || gaps.length)
    warnings.push('GitHub gets read access to the lab vault and read/write access to recovery. Activation, USB media, backup keys and SSH private keys stay unchanged.')
  const pending = journal.state.rotation
  const effects = [
    ...(groups.size ? ['Replace the selected credentials, verify them, then retire superseded managed tokens.'] : [
      'Fill missing settings above. Owner choices can open provider pages and request consent.' +
        (needsKey ? ' List local SSH public keys for selection.' : ''),
    ]),
    ...(!groups.size || groups.has('drive') ? ['Verify Drive grants. Missing or renewed grants require browser consent.' +
      (lab.stage ? ' Check staging isolation and create a private Drive marker if needed.' : '')] : []),
    ...(lab.stage && (!groups.size || groups.has('staging') || groups.has('certificate')) ?
      ['Check the staging service, DNS and TLS. Configure missing entries.'] : []),
    'Save setup records as needed and run protected GitHub credential checks when verification is due.',
    ...(active && lab.fleet ? ['Run Deploy on main to roll out credentials to the active fleet.'] : []),
  ]
  const data = { repo: github.repo, domain, tailnet: tenant.suffix, active, gaps, warnings, effects, prerequisites, prepare,
    vaults: lab.vaults.map(v => ({ name: v.name, action: v.id ? 'reuse' : 'create' })),
    rotate: [...groups].sort(), resume: pending ? resumeCommand(pending) : null }
  const text = [fields({ Repository: github.repo, Domain: domain, Tailnet: tenant.suffix,
    Vaults: data.vaults.map(v => v.name + ' (' + v.action + ')').join(', '),
    Management: 'https://home.' + domain, Backups: 'https://backup.' + domain, Enrollment: 'https://enroll.' + domain + '/status',
    ...(lab.stage && { Staging: 'https://backup.staging.' + domain }), Deployments: active ? 'enabled' : 'disabled' }),
    ...(data.resume ? ['Interrupted rotation. Resume with ' + data.resume] : []),
    ...(gaps.length ? gaps.map(g => '• ' + g) : ['Required entries present.']),
    ...(groups.size ? ['Rotate  ' + data.rotate.join(', ')] : []), ...warnings,
    ...(prepare.length ? ['', 'What you’ll need', ...prepare.map(e => '• ' + e)] : []),
    '', 'If approved', ...effects.map(e => '• ' + e)].join('\n')
  return { data, text }
}

async function checkEnrollment(lab: Setup) {
  const reason = 'Check the deployed Worker and finish pending enrollments before rotating the fleet.'
  const current = lab.github.api('contents/hosts.json?ref=main')
  check(current.encoding === 'base64' && current.type === 'file', reason)
  const desired = decode(Buffer.from(current.content, 'base64').toString('utf8'), reason)
  const { hosts } = await lab.io.request('enroll.' + lab.domain, '/hosts',
    { bearer: lab.vault.get('deploy-token', 'password'), reason })
  check(desired && typeof desired === 'object' && !Array.isArray(desired) && hosts && !Array.isArray(hosts) &&
    Object.entries(desired as Record<string, Data>).every(([name, config]) =>
      hosts[name]?.name === name && hosts[name].address && hosts[name].state === 'verified' &&
      hosts[name].generation === config.generation), reason)
}

async function validate(lab: Setup, gaps: string[]) {
  const { targets, github, domain, journal, groups, active, recovery, vault, cf, env, fleet, io } = lab
  for (const [target, v, schema] of targets) {
    const raw = v.get(metadata, 'homelab-check')
    check(raw || !journal.state.checks?.[target.name]?.passed, 'Restore the missing ' + target.name + ' verification record.')
    if (!raw) continue
    const proof = decode(raw, 'Invalid credential verification record.')
    check(proof.repo === github.repo && proof.vault === v.id && (proof.domain ?? domain) === domain &&
      proof.environment === target.name, 'The verification record belongs to another lab.')
    for (const [title, [id]] of Object.entries(proof.items as Record<string, [string, number]>))
      check(!Object.hasOwn(schema, title) || (v.items[title]?.id === id && !missing(v, { [title]: schema[title] }).length),
        `Restore the original ${target.name} ${title} item and fields from 1Password history.`)
  }
  if (groups.size) check(!gaps.length && journal.state.binding, 'Run homelab init before rotating credentials.')
  if (active) check(recovery.id && vault.id && !cf.missing.length && env.get('RECOVERY_VAULT_ID'),
    'Production is enabled. Restore the original vault and bucket bindings before setup.')
  // Collect only local validation errors from the already approved batch.
  // Never continue on to a provider after an access failure or invalid binding.
  const problems = new Set<string>()
  const inspectValue = (validate: () => void, context = '') => {
    try { validate() }
    catch (error) {
      if (!(error instanceof Stop) || error.code !== 'failed') throw error
      problems.add(context + error.message)
    }
  }
  if (!groups.size || groups.has('drive'))
    savedDriveProjects(vault, lab.test, lab.stage, error => problems.add(error.message))
  for (const [title, label] of [['dashboards', 'owner'], ['dashboards', 'email'], ['monitoring', 'email']]) {
    const address = vault.get(title, label)
    if (address && !email.test(address)) problems.add('Check the email address in ' + title + '/' + label + ' in the lab vault.')
  }
  for (const [slot, [title, keys]] of Object.entries(cfSlots)) inspectValue(() => {
    const { existing } = savedCredential(vault, slot, title, keys)
    if (groups.has('cloudflare') || !existing[0]) cf.policies(slot)
  })
  const key = vault.get('recovery', 'public-key'), seed = vault.get('installer', 'otp')
  if (key) inspectValue(() => verifyKey(io, key), 'Check recovery/public-key. ')
  if (seed && !otp.test(seed)) problems.add('Check the existing installer OTP in 1Password (installer/otp).')
  if (env.get('ACME_TERMS') && !terms.test(env.get('ACME_TERMS'))) problems.add('Check the accepted Let’s Encrypt agreement.')
  const clients: [string, string][] = []
  for (const [slot, [title]] of Object.entries(tsSlots)) inspectValue(() => {
    const { existing: [client, secret] } = savedCredential(vault, slot, title, clientFields)
    if (client && !groups.has('tailscale')) clients.push([client, secret])
  })
  if (problems.size) throw new Stop([...problems].join('\n'), 'invalid_settings', 1, {
    resolution: 'Review these settings together. Keep existing credentials and check their history before replacing anything.',
    effect: 'No changes made. Retrying checks the providers and reads the lab vault again.',
    retry: 'homelab credentials status' + (lab.stage ? ' --staging' : ''),
  })
  if (groups.size || active) check(cf.published() === active,
    'Production activation and the published enrollment Worker disagree. Reconcile them before rotating.')
  if (active && fleet && !journal.state.rotation) await checkEnrollment(lab)
  for (const [client, secret] of clients) await verifyClient(io, client, secret)
  github.checkWorkflow('deploy')
  github.checkWorkflow('credentials')
}

async function reconcile(lab: Setup) {
  const { io, github, domain, previous, sync, vaults, journal, env, stage, tenant, cf, vault, recovery, test, groups, fleet } = lab
  const init = !groups.size
  const rotation = init ? undefined : journal.begin([...groups].sort(), !!stage)
  if (init) {
    const saveOwner = await collectOwner(vault, tenant, env)
    if (sync) checkCheckout(io, previous)
    github.pinDomain(domain)
    if (sync) saveDomain(io, previous, domain)
    for (const v of vaults) v.create()
    Object.assign(journal.state.binding ??= {}, lab.identity())
    journal.save()
    env.prepare()
    stage?.prepare()
    saveOwner()
  }
  if (init || groups.has('access') || groups.has('github')) await generate(journal, github, rotation)
  if (init || groups.has('cloudflare')) await cf.apply(journal, env, !init)
  if (init || groups.has('tailscale')) await tenant.apply(journal, env, stage, !init)
  if (init || groups.has('drive')) await drive(journal, test, stage, rotation?.id)
  if (stage && test && (init || groups.has('staging') || groups.has('certificate')))
    await staging(test, vault, stage, tenant, cf.zone, domain, env.get('ACME_TERMS'), rotation)
  if (init || groups.has('vault')) {
    if (stage && test) {
      if (init) stage.setVariable('STAGING_VAULT', test.name)
      await stage.linkVault(journal, test, undefined, !init)
    }
    if (init) env.setVariable('OP_VAULT', vault.name)
    await env.linkVault(journal, vault, recovery, !init)
    if (init) env.setVariable('RECOVERY_VAULT_ID', recovery.id!)
  }
  check(!missing(vault, production).length && (!test || !missing(test, trial).length),
    'Check missing entries with homelab credentials status.')
  if (init || fleet) await verifyBinding(journal, env, vault, production, recovery)
  if (stage && test) await verifyBinding(journal, stage, test, trial)
  if (rotation && lab.active && fleet) {
    await workflow(journal, github, rotation.deployment ??= {}, 'deploy', 'Credential rollout', { credential_rotation: rotation.id })
    check(rotation.deployment.passed, 'Deployment verification is still pending.')
  }
  if (groups.has('cloudflare')) await cf.finalize(journal)
  if (groups.has('tailscale')) await tenant.finalize(journal)
  if (rotation && groups.has('github') && !rotation.pat) {
    io.guide('https://github.com/settings/personal-access-tokens', 'The new dispatch grant passed. Revoke only the old enrollment token.')
    await io.confirm('Has the old dispatch token been retired?')
    rotation.pat = true
    journal.save()
  }
  await accounts(journal, lab.targets.map(([env]) => env))
  if (rotation) {
    try { journal.finish() }
    catch (error) {
      if (!(error instanceof Stop)) throw error
      throw new Stop('Final rotation receipt unconfirmed. Do not start a new rotation.', 'unconfirmed', 1, {
        resolution: 'Check 1Password access and resume only this rotation.',
        effect: 'If the final receipt was saved, the retry makes no changes.',
        retry: resumeCommand(rotation),
      })
    }
  }
}

export async function credentials(io: IO, opts: Options, available = executable): Promise<Result> {
  if (!opts.preview && !io.interactive && !(opts.rotating && io.yes))
    throw new Stop('Changes require a reviewed plan.', 'input_required', 3, {
      resolution: 'Preview first. After review, continue in a private interactive terminal.',
      effect: 'A preview asks for provider and lab vault access separately and applies no changes.',
      retry: opts.retry + ' --dry-run' + (io.json ? ' --json' : ' --no-input'),
    })
  requireTools(io, available, opts.preview)
  const lab = await inspect(io, opts)
  if (opts.resume && !lab.journal.state.rotation)
    return { data: { repo: lab.github.repo, domain: lab.domain, rotated: [], alreadyFinished: true },
      text: 'This rotation already finished. No changes made.' }
  const result = plan(lab, available)
  await validate(lab, result.data.gaps)
  if (opts.preview) return result
  io.log(result.text)
  requireTools(io, available, false, result.data.prerequisites)
  if (lab.groups.size) {
    const action = lab.journal.state.rotation ? 'Resume this rotation' : 'Start a new rotation'
    await io.confirm(action + ' and retire old managed tokens after verification?', true)
    if (!io.interactive && [...lab.groups].some(g => ['tailscale', 'github', 'certificate', 'drive', 'vault'].includes(g)))
      throw new Stop('This rotation needs owner consent. Continue in a private interactive terminal.', 'input_required', 3)
  } else {
    await io.confirm('Apply these changes and verify access in the protected GitHub environments?')
  }
  try { await reconcile(lab) }
  finally {
    if (lab.tenant.token) io.log('Revoke the temporary setup API token at https://login.tailscale.com/admin/settings/keys')
  }
  return { data: { repo: lab.github.repo, domain: lab.domain, rotated: result.data.rotate, verified: true },
    text: 'Finished. Activation settings are unchanged.' }
}
