import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, decode, domainPattern, executable, hex, install, IO, readDomain, Stop, usage, type Data } from '../io.mts'
import { Environment, GitHub } from '../github.mts'
import { baseTools, rotationGroups } from '../commands.mts'
import { fields, type Result } from '../output.mts'
import { Journal, metadata, op, stable, Vault } from '../vault.mts'
import { chooseDomain, Cloudflare, slots as cfSlots } from './cloudflare.mts'
import { clientFields, federation, slots as tsSlots, Tailnet, verifyClient } from './tailnet.mts'
import { email, generate, otp, owner, terms, verifyKey } from './access.mts'
import { drive } from './drive.mts'
import { staging } from './staging.mts'
import { production, trial, type Schema } from './proof.mts'
import { accounts, verifyBinding, workflow } from './rollout.mts'

const legacyStage = 'homelab-staging'
const missing = (v: Vault, schema: Schema) => Object.entries(schema).flatMap(([title, keys]) =>
  keys.filter(key => !v.get(title, key)).map(key => title + '/' + key))

export function options(command: string, args: Data, parts: string[]) {
  const rotating = command === 'credentials rotate'
  usage(!args.all || !parts.length, 'Use --all or explicit credential groups.')
  const groups = args.all ? ['all'] : parts
  usage(groups.every(group => rotationGroups.includes(group) || (groups.length === 1 && ['all', 'routine'].includes(group))),
    'Use routine, --all or named groups. See homelab credentials rotate --help.')
  usage(!args.domain || domainPattern.test(args.domain), 'Check the selected domain.')
  return { command, rotating, groups, stage: !!args.staging || groups.some(g => ['staging', 'certificate'].includes(g)),
    requested: args.domain as string | undefined, preview: !!args['dry-run'] || command === 'credentials status' }
}

type Options = ReturnType<typeof options>

export function tools(required: string[], available = executable) {
  const problems = required.filter(k => !available(k)).map(k => install[k])
  check(!problems.length, problems.join('\n'))
}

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
  const github = new GitHub(io, io.checkout()).inspect()
  const env = new Environment(github, 'production')
  const stage = opts.stage ? new Environment(github, 'staging') : undefined
  const previous = readDomain(io.cwd)
  const { domain, zone } = await selectDomain(env, stage, previous.trim(), opts)
  const cf = new Cloudflare(domain, env)
  check(!zone || zone === cf.zone, 'The Cloudflare zone changed. Rerun homelab credentials status.')
  const tenant = new Tailnet(io, env)
  const sync = previous.replace(/\r?\n$/, '') !== domain
  if (sync) {
    check(!opts.rotating, 'Run homelab init to synchronize config/domain before rotating.')
    checkCheckout(io, previous)
  }
  if (!env.secrets.OP_SERVICE_ACCOUNT_TOKEN) {
    const account = op(io, ['whoami']).email
    io.log('1Password  ' + (email.test(account) ? account : 'Check your selected op account'))
  }
  const list: Data[] = op(io, ['vault', 'list'])
  const vault = new Vault(io, env.get('OP_VAULT') || domain, list, [...Object.keys(production), metadata])
  const journal = new Journal(vault, github.repo, domain)
  const binding = journal.state.binding ?? {}
  const byId = (id: string) => {
    const matches = list.filter(v => v.id === id)
    check(matches.length === 1, 'A configured vault is inaccessible. Restore access before continuing.')
    return matches[0].name
  }
  const recoveryId = env.get('RECOVERY_VAULT_ID')
  const recovery = new Vault(io, recoveryId ? byId(recoveryId) : domain + '-recovery', list, [])
  let test: Vault | undefined
  if (stage) {
    const name = stage.get('STAGING_VAULT') || (binding.staging && byId(binding.staging)) ||
      (stage.secrets.STAGING_VAULT_TOKEN && legacyStage)
    test = new Vault(io, name || domain + '-staging', list, [...Object.keys(trial), metadata])
    check(!name || test.id, 'The configured staging vault is inaccessible. Restore access.')
  }
  const vaults = test ? [vault, recovery, test] : [vault, recovery]
  check(new Set(vaults.map(v => v.name.toLowerCase())).size === vaults.length, 'Use distinct vaults.')
  for (const v of [vault, recovery])
    check(![legacyStage, domain + '-staging'].includes(v.name.toLowerCase()) && (!binding.staging || v.id !== binding.staging),
      'The staging vault cannot be used for production.')
  check(vault.id || !(env.get('OP_VAULT') || env.secrets.OP_SERVICE_ACCOUNT_TOKEN),
    'Configured lab vault is missing. Check the selected 1Password account.')
  const identity = () => ({ account: cf.account, zone: cf.zone, tailnet: tenant.suffix,
    lab: vault.id, recovery: recovery.id, ...(test && { staging: test.id }) })
  for (const [key, value] of Object.entries(identity()))
    check(!Object.hasOwn(binding, key) || binding[key] === value, 'Restore the original ' + key + ' for this lab.')
  const active = github.variables.LAB_ENABLED === 'true'
  const targets: [Environment, Vault, Schema][] = [[env, vault, production]]
  if (stage && test) targets.push([stage, test, trial])
  const groups = selectGroups(opts, active, journal.state.rotation)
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

function plan(lab: Setup) {
  const { github, env, domain, cf, active, vault, journal, targets, groups, tenant } = lab
  const gaps: string[] = [], warnings: string[] = []
  if (!github.variables.LAB_DOMAIN) gaps.push('Set GitHub repository variable LAB_DOMAIN to ' + domain)
  if (lab.sync) gaps.push('Update local config/domain to ' + domain + ' without committing or pushing')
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
  const data = { repo: github.repo, domain, tailnet: tenant.suffix, active, gaps, warnings,
    vaults: lab.vaults.map(v => ({ name: v.name, action: v.id ? 'reuse' : 'create' })),
    rotate: [...groups].sort(), resume: pending ? 'homelab credentials rotate' + (pending.staging ? ' --staging' : '') : null }
  const text = [fields({ Repository: github.repo, Domain: domain, Tailnet: tenant.suffix,
    Vaults: data.vaults.map(v => v.name + ' (' + v.action + ')').join(', '),
    Management: 'https://home.' + domain, Backups: 'https://backup.' + domain, Enrollment: 'https://enroll.' + domain + '/status',
    ...(lab.stage && { Staging: 'https://backup.staging.' + domain }), Deployments: active ? 'enabled' : 'disabled' }),
    ...(data.resume ? ['Interrupted rotation. Resume with ' + data.resume] : []),
    ...(gaps.length ? gaps.map(g => '• ' + g) : ['Required entries present.']),
    ...(groups.size ? ['Rotate  ' + data.rotate.join(', ')] : []), ...warnings].join('\n')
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

async function validate(lab: Setup, gaps: string[], available: typeof executable) {
  const { targets, github, domain, journal, groups, active, recovery, vault, cf, env, test, fleet, io } = lab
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
  if (groups.size || active) check(cf.published() === active,
    'Production activation and the published enrollment Worker disagree. Reconcile them before rotating.')
  if (active && fleet && !journal.state.rotation) await checkEnrollment(lab)
  const extra = []
  if (groups.has('drive') || !vault.get('backup', 'rclone-config') || !vault.get('vm-backup', 'rclone-config') ||
    (test && !test.get('backup', 'rclone-config'))) extra.push('rclone')
  if (test && (groups.has('certificate') || missing(test, { tls: trial.tls }).length)) extra.push('openssl')
  tools(extra, available)
  for (const [slot, [title, keys]] of Object.entries(cfSlots))
    if (groups.has('cloudflare') || !vault.get(title, keys[0])) cf.policies(slot)
  for (const [title] of Object.values(tsSlots)) {
    const pair = clientFields.map(key => vault.get(title, key))
    check(!pair.some(Boolean) || pair.every(Boolean), 'Restore the incomplete Tailscale client in ' + title + '.')
    if (pair.every(Boolean) && !groups.has('tailscale')) await verifyClient(io, pair[0], pair[1])
  }
  const key = vault.get('recovery', 'public-key'), seed = vault.get('installer', 'otp')
  if (key) verifyKey(io, key)
  check(!seed || otp.test(seed), 'Check the existing installer OTP in 1Password.')
  check(!env.get('ACME_TERMS') || terms.test(env.get('ACME_TERMS')), 'Check the accepted Let’s Encrypt agreement.')
  github.checkWorkflow('deploy')
  github.checkWorkflow('credentials')
}

async function reconcile(lab: Setup) {
  const { io, github, domain, previous, sync, vaults, journal, env, stage, tenant, cf, vault, recovery, test, groups, fleet } = lab
  const init = !groups.size
  const rotation = init ? undefined : journal.begin([...groups].sort(), !!stage)
  if (init) {
    if (sync) checkCheckout(io, previous)
    github.pinDomain(domain)
    if (sync) saveDomain(io, previous, domain)
    for (const v of vaults) v.create()
    Object.assign(journal.state.binding ??= {}, lab.identity())
    journal.save()
    env.prepare()
    stage?.prepare()
    await owner(vault, tenant, env)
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
  if (rotation) journal.finish()
}

export async function credentials(io: IO, opts: Options, available = executable): Promise<Result> {
  tools(baseTools, available)
  const lab = await inspect(io, opts)
  const result = plan(lab)
  await validate(lab, result.data.gaps, available)
  if (opts.preview) return result
  io.log(result.text)
  if (lab.groups.size) {
    if (lab.active && lab.fleet) io.log('Deploy on main will update fleet credentials without applying workload changes.')
    await io.confirm('Rotate these credentials and retire old managed tokens after verification?', true)
    if (!io.interactive && [...lab.groups].some(g => ['tailscale', 'github', 'certificate', 'drive', 'vault'].includes(g)))
      throw new Stop('This rotation needs owner consent. Continue in a private interactive terminal.', 'input_required', 3)
  } else if (result.data.gaps.length) {
    await io.confirm('Apply these changes and verify access in the protected GitHub environments?')
  }
  try { await reconcile(lab) }
  finally {
    if (lab.tenant.token) io.log('Revoke the temporary setup API token at https://login.tailscale.com/admin/settings/keys')
  }
  return { data: { repo: lab.github.repo, domain: lab.domain, rotated: result.data.rotate, verified: true },
    text: 'Finished. Activation settings are unchanged.' }
}
