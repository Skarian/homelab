import { reviewReads } from './doctor.mts'
import { Environment, Failed, GitHub } from './github.mts'
import { capacity } from './inventory.mts'
import { check, Stop, usage, type Data } from './io.mts'
import { hostName, Lab } from './lab.mts'
import { badge, fields, gib, heading, section, wrap, type Result } from './output.mts'
import { dedicated, Journal, metadata, op, Vault } from './vault.mts'
import { inventory, proposal } from './setup/host.mts'
import { production } from './setup/proof.mts'
import { setupCopy } from './setup/setup-copy.mts'
import { Tailnet } from './setup/tailnet.mts'

type Role = 'management' | 'backup'
type Feature = { flag: string, unlocks: string, needs: string[], vm?: Role, deploy: boolean, before?: string, next: (domain: string, repo: string) => string }

// Listed so that each feature follows the ones it needs. The needs come from
// deploy.yml, commission.py, power.yml and staging.yml.
export const features: Record<string, Feature> = {
  dashboards: { flag: 'LAB_DASHBOARDS', needs: [], deploy: true,
    unlocks: 'Private HTTPS for the management and backup dashboards over Tailscale',
    next: domain => `Open https://home.${domain} or https://backup.${domain} from a Tailscale device. The first login is root@pam in the recovery vault.` },
  platform: { flag: 'LAB_PLATFORM', needs: ['dashboards'], vm: 'management', deploy: true,
    unlocks: 'All hosts in Proxmox Datacenter Manager, and homelab status and health --live',
    next: domain => `Open https://home.${domain} and check that every host is listed.` },
  sso: { flag: 'LAB_SSO', needs: ['dashboards'], vm: 'management', deploy: true,
    unlocks: 'Sign in to both dashboards with your Tailscale account',
    next: domain => `Open https://home.${domain} and choose the tailscale realm. Keep the root@pam logins for emergencies.` },
  power: { flag: 'LAB_POWER', needs: ['platform'], deploy: false,
    unlocks: 'homelab vm start, stop and reboot, and homelab host shutdown and reboot',
    next: (_, repo) => `Run homelab vm list${repo}, then preview a change with homelab vm stop VM --dry-run${repo}.` },
  'vm-backup': { flag: 'LAB_VM_BACKUP', needs: ['dashboards'], vm: 'backup', deploy: true,
    unlocks: 'Encrypted VM backups to Google Drive (restoring also needs monitoring)',
    next: (_, repo) => `Check homelab backup list${repo} after the first scheduled backup and test a restore before you rely on it.` },
  monitoring: { flag: 'LAB_MONITORING', needs: [], deploy: true,
    unlocks: 'Host health reports, backup history, restores and alert emails',
    before: 'First verify your alert address and sending domain in Cloudflare Email Service',
    next: (_, repo) => `Alert emails start muted. Run homelab alerts resume${repo} when you want them.` },
  staging: { flag: 'LAB_STAGING', needs: [], deploy: false,
    unlocks: 'Temporary backup rehearsals with homelab staging start',
    next: (_, repo) => `Run homelab staging start${repo}.` },
}

// Sizes from terraform/platform.tf, including the backup cache disk.
const sizes: Record<Role, { memory: number, disk: number }> = {
  management: { memory: 2, disk: 24 }, backup: { memory: 4, disk: 32 + 64 },
}
const roles: Role[] = ['management', 'backup']
const GiB = 1024 ** 3
const placementFile = 'terraform/placement.tf'
const stagingSettings = ['STAGING_CLIENT_ID', 'STAGING_AUDIENCE', 'STAGING_DRIVE_ACCOUNT', 'STAGING_DRIVE_CLIENT_ID', 'STAGING_VIP', 'STAGING_VAULT']
const stagingSecrets = ['STAGING_DENIED_FILE', 'STAGING_VAULT_TOKEN']
const deploySettings = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_ZONE_ID', 'TAILSCALE_FEDERATED_CLIENT_ID', 'TAILSCALE_FEDERATED_AUDIENCE',
  'PLATFORM_TAILNET', 'ACME_TERMS', 'RECOVERY_VAULT_ID', 'OP_VAULT']

function chain(name: string): string[] {
  const wanted = new Set<string>()
  const add = (key: string) => { wanted.add(key); features[key].needs.forEach(add) }
  add(name)
  return Object.keys(features).filter(key => wanted.has(key))
}

const line = (role: Role) => new RegExp('^(\\s*' + role + '\\s*=\\s*)(null|"([a-z0-9-]+)")(?=\\s*(?:#.*)?$)', 'gm')

export function placed(source: string): Record<Role, string | undefined> {
  return Object.fromEntries(roles.map(role => {
    const rows = [...source.replace(/\r\n/g, '\n').matchAll(line(role))]
    check(rows.length === 1, `Could not read the ${role} host in ${placementFile} on main. Set both hosts there in a pull request, then retry.`)
    return [role, rows[0][3]]
  })) as Record<Role, string | undefined>
}

type State = Awaited<ReturnType<typeof read>>

// Everything here comes from GitHub, so another computer sees the same state
// and an interrupted request needs no local record.
async function read(lab: Lab) {
  const gh = await lab.owner('deploy', [])
  const rows = await gh.list('actions/variables', 'variables')
  gh.environments = (await gh.list('environments', 'environments')).map(e => e.name)
  const env = await new Environment(gh, 'production').load()
  const flags = Object.values(features).map(f => f.flag)
  const overrides = ['LAB_ENABLED', ...flags].filter(flag => Object.hasOwn(env.variables, flag))
  check(!overrides.length, `Remove ${overrides.join(', ')} from the production environment on GitHub. Feature switches must be repository variables.`)
  const base = await gh.api('commits/main')
  const source = await gh.file(placementFile, base.sha)
  const runs: Data[] = (await gh.api('actions/workflows/deploy.yml/runs?branch=main&per_page=100')).workflow_runs
  check(Array.isArray(runs), 'GitHub did not list the Deploy runs.')
  const fleet = runs.filter(r => ['push', 'workflow_dispatch'].includes(r.event) &&
    !/^(?:Enrollment dispatch check|Live trial |Enrollment deployment enrolled lab-\d+-\d+$)/.test(r.display_title))
  // Tunnel-only runs and host trials share the workflow but skip the fleet.
  let deployed = 0
  for (const run of fleet.filter(r => r.conclusion === 'success')) {
    const jobs = await gh.list(`actions/runs/${run.id}/jobs`, 'jobs')
    const passed = (name: string) => jobs.some(j => String(j.name).replace(/^homelab \/ /, '') === name && j.conclusion === 'success')
    if (!passed('deploy (deploy)') || passed('cleanup')) continue
    deployed = Date.parse(run.created_at)
    break
  }
  const on = (name: string) => gh.variables[features[name].flag] === 'true'
  const changed = (name: string) => Date.parse(rows.find(r => r.name === features[name].flag)?.updated_at)
  return { lab, gh, env, base, source, placement: placed(source), on, changed,
    // A switch only takes effect with a successful Deploy that started later.
    live: (name: string) => on(name) && (!features[name].deploy || changed(name) <= deployed),
    enabled: gh.variables.LAB_ENABLED === 'true',
    active: fleet.filter(r => r.status !== 'completed') }
}

function vms(names: string[], placement: State['placement']): Role[] {
  const missing = roles.filter(role => names.some(name => features[name].vm === role) && !placement[role])
  // Dashboards serve whichever platform VMs exist, but need at least one.
  if (names.includes('dashboards') && !missing.length && roles.every(role => !placement[role])) missing.push('management')
  return missing
}

async function stagingGaps(gh: GitHub) {
  if (!gh.environments.includes('staging')) return ['the staging environment']
  const env = await new Environment(gh, 'staging').load()
  return [...stagingSettings.filter(key => !env.get(key)), ...stagingSecrets.filter(key => !env.secrets[key])]
}

export async function featureList(lab: Lab): Promise<Result> {
  const state = await read(lab)
  const stage = await stagingGaps(state.gh)
  const rows = Object.entries(features).map(([name, feature]) => {
    const missing = [
      ...(name !== 'staging' && !state.enabled ? ['homelab activate'] : []),
      ...feature.needs.filter(need => !state.live(need)),
      ...vms([name], state.placement).map(role => 'a host for the ' + role + ' VM'),
      ...(name === 'staging' && stage.length ? ['homelab init --staging'] : []),
    ]
    const status = state.live(name) ? 'on' : state.on(name) ? 'waiting for Deploy' : 'off'
    return { name, status, unlocks: feature.unlocks, missing }
  })
  return {
    data: { repo: state.gh.repo, domain: lab.domain, features: rows, placement: Object.fromEntries(roles.map(r => [r, state.placement[r] ?? null])) },
    text: [
      heading('Features for ' + lab.domain, state.gh.repo),
      ...rows.map(({ name, status, unlocks, missing }) => section(name, [fields({
        State: badge(status, status === 'on' ? 'good' : status === 'off' ? 'muted' : 'warn'),
        Unlocks: unlocks,
        ...(missing.length && { Needs: missing.join(', ') }),
      }, '  ', 80)])),
      wrap('Turn one on with homelab feature enable NAME. It also turns on the features it needs and checks saved credentials first.' +
        (lab.io.repoFlag ? ' Add' + lab.io.repoFlag + '.' : ''), 80),
    ].join('\n\n'),
  }
}

async function setSwitch(gh: GitHub, flag: string, value: 'true' | 'false') {
  const edit = Object.hasOwn(gh.variables, flag)
  let lost: unknown
  try { await gh.api('actions/variables' + (edit ? '/' + flag : ''), edit ? 'PATCH' : 'POST', { name: flag, value }) }
  catch (error) { lost = error }
  // A lost reply says nothing about the write, so read the value back.
  const saved = await gh.api('actions/variables/' + flag).catch(error => { throw lost ?? error })
  if (saved.value !== value) throw lost ?? new Stop('GitHub did not confirm ' + flag + '.')
  gh.variables[flag] = value
}

async function credentials(state: State) {
  const { gh, env, lab } = state, io = lab.io
  const list = await op(io, ['vault', 'list'])
  const vault = await Vault.open(io, dedicated(env.get('OP_VAULT')), list, [...Object.keys(production), metadata])
  const journal = new Journal(vault, gh.repo, lab.domain)
  const init = ' Run homelab init' + io.repoFlag + ' first.'
  check(vault.id && journal.state.binding?.lab === vault.id && journal.state.binding.recovery === env.get('RECOVERY_VAULT_ID') &&
    list.some((v: Data) => v.id === env.get('RECOVERY_VAULT_ID')), 'The lab or recovery vault does not match the setup record.' + init)
  check(!journal.state.rotation, 'Finish the pending credential rotation first. Run homelab credentials status' + io.repoFlag + '.')
  const missing = Object.entries(production).flatMap(([title, keys]) => keys.filter(key => !vault.get(title, key)).map(key => title + '/' + key))
  check(!missing.length, 'Deploy needs these entries in 1Password. ' + missing.join(', ') + '.' + init)
  return journal
}

// Deploy checks capacity again before it creates anything.
async function room(lab: Lab, host: string, missing: Role[]) {
  let info: Data
  try { info = (await capacity(lab, host)).data }
  catch (error) {
    lab.io.warn(`Could not check free space on ${host}. Deploy checks it before creating a VM.\n` + lab.io.diagnostics.capture('Check capacity on ' + host, error))
    return
  }
  const memory = missing.reduce((sum, role) => sum + sizes[role].memory, 0) * GiB
  const disk = missing.reduce((sum, role) => sum + sizes[role].disk, 0) * GiB
  check(info.memoryBytes.remaining >= memory,
    `${host} has ${gib(Math.max(0, info.memoryBytes.remaining))} of unassigned RAM and the ${missing.join(' and ')} VM needs ${gib(memory)}. Nothing was changed.`)
  const free = Math.max(0, ...info.storage.filter((s: Data) => s.active).map((s: Data) => Number(s.physicalFreeBytes) || 0))
  check(free >= disk, `${host} has ${gib(free)} free on its largest store and the ${missing.join(' and ')} VM needs ${gib(disk)}. Nothing was changed.`)
}

async function place(state: State, name: string, missing: Role[], args: Data, command: string): Promise<Result> {
  const { lab, gh, base, source } = state, io = lab.io
  const declared = (await inventory(gh, base.sha)).hosts
  const verified = (await lab.hosts()).filter(h => h.state === 'verified' && Object.hasOwn(declared, h.name)).map(h => h.name)
  check(verified.length, 'No enrolled host can run the ' + missing.join(' and ') + ' VM yet. Finish enrolling a host first.')
  let host = args.host as string | undefined
  if (!host && verified.length === 1) host = verified[0]
  if (!host && !io.interactive) throw new Stop('Choose a host for the ' + missing.join(' and ') + ' VM with --host. Enrolled hosts: ' + verified.join(', '), 'input_required', 3)
  host ??= await io.choose('Which host should run the ' + missing.join(' and ') + ' VM?', verified.map(h => ({ value: h, label: h })))
  check(verified.includes(host), host + ' has not finished enrollment. Enrolled hosts: ' + verified.join(', '))
  await room(lab, host, missing)
  const content = missing.reduce((text, role) => text.replace(line(role), (_, lead) => lead + '"' + host + '"'), source)
  const after = placed(content)
  check(content !== source && roles.every(role => after[role] === (missing.includes(role) ? host : state.placement[role])),
    'Could not prepare the change to ' + placementFile + '. Edit it on GitHub.')
  const what = missing.join(' and ')
  const change = await proposal(gh, base, { branch: 'homelab-place-' + missing.join('-'), path: placementFile, content,
    title: `Run the ${what} VM on ${host}`, body: `Assign the ${what} VM to ${host}. Merging starts a Deploy that creates it.` })
  const data = { repo: gh.repo, feature: name, host, place: missing, enabled: false }
  const next = [
    'Review and merge the pull request on GitHub. Merging starts a Deploy that creates the VM.',
    'Wait for that Deploy to pass.',
    `Run ${command} again to turn on ${name}.`,
  ].map((step, i) => `  ${i + 1}. ${step}`).join('\n')
  const opened = (url: string) => ({ data: { ...data, url }, text: `Pull request ready at ${url}. ${name} is still off.\n\n${next}` })
  if (change.url) return opened(change.url)
  const plan = [
    `${name} needs the ${what} VM, which has no host yet.`, '',
    `  - Open a public branch and pull request in ${gh.repo} that sets ${what} to "${host}" in ${placementFile}`,
    `  - The VM${missing.length > 1 ? 's use' : ' uses'} ${missing.map(r => `${sizes[r].memory} GiB RAM and ${sizes[r].disk} GiB disk`).join(' plus ')}`,
    '  - Choose carefully. Changing the host later does not move a running VM',
    '  - Change no settings and merge nothing',
  ].join('\n')
  if (args['dry-run']) return { data, text: plan + '\n\nAfterwards\n' + next }
  if (!io.interactive) throw new Stop('Review this pull request in an interactive terminal.', 'input_required', 3)
  io.note(plan, 'Place the ' + what + ' VM')
  await io.confirm('Open this pull request on GitHub?', { active: 'Yes, propose', inactive: 'No, cancel' })
  return opened(await io.working('Preparing the pull request on GitHub...', change.open))
}

export async function featureEnable(lab: Lab, name: string, args: Data): Promise<Result> {
  usage(Object.hasOwn(features, name), 'Choose one of ' + Object.keys(features).join(', ') + '.')
  usage(args.host === undefined || hostName.test(args.host), 'Use an enrolled host name.')
  const io = lab.io, feature = features[name], preview = !!args['dry-run']
  const command = 'homelab feature enable ' + name + (args.host ? ' --host ' + args.host : '') + (args.repo ? ' --repo ' + args.repo : '')
  const state = await io.working('Checking the lab on GitHub...', () => read(lab))
  const { gh, env } = state
  const wanted = chain(name)
  usage(!args.host || wanted.some(key => key === 'dashboards' || features[key].vm), name + ' does not run a VM. Leave out --host.')
  if (name !== 'staging') check(state.enabled, `This lab is not active yet. Run homelab activate${io.repoFlag} before turning on features.`)
  for (const role of args.host ? roles : []) if (wanted.some(key => features[key].vm === role)) check(!state.placement[role] || state.placement[role] === args.host,
    `The ${role} VM is already assigned to ${state.placement[role]}. Changing the host does not move a running VM.`)
  const missing = vms(wanted, state.placement)
  const off = wanted.filter(key => !state.on(key))
  const waiting = wanted.filter(key => state.on(key) && !state.live(key))
  const done = (changed: string[], extra: Data = {}): Result => ({
    data: { repo: gh.repo, domain: lab.domain, feature: name, enabled: true, changed, ...extra },
    text: (changed.length ? `${name} is on for ${lab.domain}.` : `${name} is already on for ${lab.domain}. Nothing was changed.`) + '\n' + feature.next(lab.domain, io.repoFlag),
  })
  if (!missing.length && !off.length && !waiting.length) return done([])

  if (name === 'staging') {
    const gaps = await stagingGaps(gh)
    check(!gaps.length, `Staging is not set up yet (missing ${gaps.join(', ')}). Run homelab init --staging${io.repoFlag} first.`)
  }
  const deploy = missing.length > 0 || waiting.length > 0 || off.some(key => features[key].deploy)
  let journal: Journal | undefined, follow: number | undefined
  if (deploy) {
    const absent = [...deploySettings.filter(key => !env.get(key)), ...['OP_SERVICE_ACCOUNT_TOKEN'].filter(key => !env.secrets[key])]
    check(!absent.length, `Deploy needs these GitHub production settings. ${absent.join(', ')}. Run homelab init${io.repoFlag} first.`)
    const [run] = state.active
    if (run) {
      // An earlier request can still be running after a lost connection.
      const ours = !missing.length && state.active.length === 1 && run.event === 'workflow_dispatch' && run.actor?.login === gh.login &&
        waiting.length > 0 && !off.some(key => features[key].deploy) && waiting.every(key => state.changed(key) <= Date.parse(run.created_at))
      check(ours, `A Deploy is running at ${gh.url(run.id)}. Wait for it to finish, then run ${command} again. Nothing was changed.`)
      follow = run.id
    }
  }
  if (deploy && !follow) {
    await reviewReads(io, 'vaults', `Check the saved credentials in ${env.get('OP_VAULT')} that Deploy needs, and read the enrolled hosts and their free capacity.`,
      !!args['allow-vaults'], command + (preview ? ' --dry-run' : ''), 'Check 1Password and your hosts?', 'Check before Deploy')
    journal = await credentials(state)
    if (missing.length) return place(state, name, missing, args, command)
  }

  const flags = (keys: string[]) => keys.map(key => features[key].flag)
  const turnOn = off.filter(key => features[key].deploy), afterwards = off.filter(key => !features[key].deploy)
  // Initialize only fills an empty backup location. Deploy refuses it when the
  // location already holds backups, and it leaves a working datastore alone.
  const initialize = !follow && [...turnOn, ...waiting].includes('vm-backup')
  let tenant: Tailnet | undefined
  if (journal && [...turnOn, ...waiting].includes('sso')) {
    tenant = await Tailnet.inspect(io, env)
    tenant.sso = true
    await gh.checkSubject()
    if (!tenant.needsKey(journal, env)) tenant = undefined
  }
  const steps = [
    ...(feature.before && off.includes(name) ? [feature.before] : []),
    ...(follow ? ['Follow the Deploy that is already running at ' + gh.url(follow)] : []),
    ...(tenant ? ['Review the Tailscale rules for sign-in. This needs a temporary Tailscale API key'] : []),
    ...(turnOn.length ? [`Set ${flags(turnOn).join(', ')} to true in ${gh.repo}` + (turnOn.length > 1 ? ` (${name} needs ${turnOn.filter(k => k !== name).join(' and ')})` : '')] : []),
    ...(deploy && !follow ? ['Run a full Deploy on main and wait for it' + (initialize ? '. It sets up the empty backup location in Google Drive' : '')] : []),
    ...(afterwards.length ? [`Set ${flags(afterwards).join(', ')} to true` + (deploy ? ' after Deploy passes' : '. No Deploy is needed')] : []),
    ...(deploy ? [`If Deploy fails, set ${flags([...turnOn, ...waiting]).join(', ')} back to false so other deploys keep working`] : []),
  ]
  const plan = `Turn on ${name} for ${lab.domain}.\n${feature.unlocks}.\n\n` + steps.map(s => '  - ' + s).join('\n')
  const data = { repo: gh.repo, domain: lab.domain, feature: name, turnOn: flags(off), deploy, ...(initialize && { backupSetup: 'initialize' }) }
  if (preview) return { data, text: plan + '\n\nPreview only. Run ' + command + ' when ready.' }
  if (!io.interactive) throw new Stop('Review this change in an interactive terminal.', 'input_required', 3, {
    resolution: 'Preview it first, then run the command in a private interactive terminal.', effect: 'Nothing was changed.', retry: command + ' --dry-run' })
  io.note(plan, 'Turn on ' + name)
  await io.confirm('Make these changes now?', { active: 'Yes, turn on', inactive: 'No, cancel' })

  if (tenant && journal) {
    try {
      await tenant.apply(journal, env)
      await tenant.cleanupKey()
    } finally { if (tenant.token) io.warn(setupCopy.revoke) }
  }
  let url: string | undefined
  if (deploy) url = await rollout(state, turnOn, waiting, follow, initialize, command)
  for (const key of afterwards) {
    try { await setSwitch(gh, features[key].flag, 'true') }
    catch (error) {
      throw new Stop(`Could not turn on ${features[key].flag}. Everything it needs is ready. Run ${command} to retry.\n` + io.diagnostics.capture('Set ' + features[key].flag, error), 'provider')
    }
  }
  return done([...waiting, ...off], url ? { run: url } : {})
}

async function rollout(state: State, turnOn: string[], waiting: string[], follow: number | undefined, initialize: boolean, command: string) {
  const { gh, lab, base } = state, io = lab.io
  const pending = [...waiting, ...turnOn]
  const names = pending.map(key => features[key].flag).join(', ')
  // Without a successful Deploy, a half-finished feature could stop every
  // later one. Put its switches back, unless something still on depends on it.
  const restore = async () => {
    const kept: string[] = [], reverted: string[] = [], problems: string[] = []
    for (const key of [...pending].reverse()) {
      const flag = features[key].flag
      if (gh.variables[flag] !== 'true') continue
      if (Object.entries(features).some(([other, f]) => f.needs.includes(key) && gh.variables[features[other].flag] === 'true')) { kept.push(flag); continue }
      try { await setSwitch(gh, flag, 'false'); reverted.push(flag) }
      catch (error) { kept.push(flag); problems.push(io.diagnostics.capture('Set ' + flag + ' to false', error)) }
    }
    return [
      reverted.length ? `Set ${reverted.join(', ')} back to false, so other deploys work as before.` : '',
      kept.length ? `${kept.join(', ')} may still be true. Until Deploy passes, other deploys can fail. Check https://github.com/${gh.repo}/settings/variables/actions.` : '',
      'Anything Deploy already installed stays in place and the next attempt uses it.',
      `Fix the problem, then run ${command} again.`, ...problems,
    ].filter(Boolean).join('\n')
  }
  const unknown = (reason: string) => `${reason} ${names} ${pending.length > 1 ? 'are' : 'is'} still true. ` +
    `If that Deploy fails, later deploys can fail too. Run ${command} to check it and continue.`
  let run = follow, sent = !!follow
  try {
    if (!run) {
      check((await gh.api('commits/main')).sha === base.sha, 'The main branch changed. Review the plan again.')
      for (const key of turnOn) await setSwitch(gh, features[key].flag, 'true')
      sent = true
      run = await gh.dispatch('deploy', { backup_setup: initialize ? 'initialize' : 'verify', reason: 'homelab feature enable' })
    }
    io.log(`Deploy is running. Stopping this command does not stop it. Run ${command} to check it again.`)
    const { display_title, head_sha } = await gh.api('actions/runs/' + run)
    await gh.wait(run, 'deploy', display_title, { label: 'Deploy', revision: head_sha, jobs: ['deploy (deploy)'] })
    return gh.url(run)
  } catch (error) {
    const detail = error instanceof Stop ? error.message : io.diagnostics.describe(error)
    // GitHub answers 4xx before it creates a run. Any other lost reply may have.
    if (error instanceof Failed || !sent || (!run && /\bHTTP 4\d\d\b/.test(detail))) throw new Stop(detail + '\n\n' + await restore(), error instanceof Stop ? error.code : 'failed')
    throw new Stop(detail + '\n\n' + unknown(run ? 'Could not confirm the result of Deploy.' : 'Could not confirm that Deploy started.'), 'unconfirmed')
  }
}
