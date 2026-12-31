import { domainPattern, executable, install, instructions, IO, readDomain, Stop, type Data, type Guidance } from './io.mts'
import { retry, signIns } from './sessions.mts'
import { selection } from './repository.mts'
import { standaloneCopy as copy } from './setup/standalone-copy.mts'
import { badge, heading, section, table, type Result } from './output.mts'

const required = ['op', 'gh', 'cf', 'tailscale', 'ssh-keygen']
const optional: Record<string, string> = {
  git: 'local checkout',
  rclone: 'Google Drive backups', openssl: 'staging HTTPS', lego: 'automatic staging HTTPS', ssh: 'VM terminal', npm: 'CLI updates',
}
const versions: Record<string, string[]> = {
  git: ['--version'], gh: ['--version'], op: ['--version'], openssl: ['version'], lego: ['--version'], rclone: ['--version'],
}

// Probe help locally rather than inferring support from the latest release.
// No account commands, package managers or update checks in this path.
const opReads = [['user', 'get', '--me'], ['item', 'list', '--include-archive', '--vault'], ['item', 'get', '--reveal', '--vault']]
const opWrites = [['vault', 'create', '--description'], ['item', 'create', '--reveal', '--ssh-generate-key', '--vault'],
  ['item', 'edit', '--reveal', '--vault'], ['service-account', 'create', '--raw', '--vault']]

async function probe(io: IO, tool: string, args: string[]) {
  try {
    return await io.run(tool, args, { timeout: 5, env: { OP_BIOMETRIC_UNLOCK_ENABLED: 'false', OP_CACHE: 'false' } })
  } catch (error) { io.diagnostics.capture('Check ' + tool + ' compatibility', error); return '' }
}

async function compatibility(io: IO, preview: boolean) {
  for (const [kind, action, ...flags] of preview ? opReads : [...opReads, ...opWrites]) {
    const help = await probe(io, 'op', [kind, action, '--help'])
    const missing = flags.filter(flag => !new RegExp('(?:^|\\s)' + flag + '(?:\\s|=|$)').test(help))
    if (missing.length) return {
      message: `Cannot confirm op ${kind} ${action} supports ${missing.join(' and ')}.`,
      resolution: `Run op ${kind} ${action} --help and check which op binary is on your PATH.`,
      effect: 'Replacing 1Password CLI changes software on this computer.',
      retry: 'homelab doctor',
    }
  }
}

export function toolStatus(tool: string, available: typeof executable) {
  let denied = false
  const found = available(tool, () => { denied = true })
  return found ? 'found' : denied ? 'inaccessible' : 'missing'
}

function missingTool(tool: string, status: string) {
  if (status === 'inaccessible') return {
    message: `${tool} is on PATH but inaccessible to this terminal.`,
    resolution: `Try running ${tool} in your normal terminal and check its file permissions.`,
    effect: 'Checking again only runs local help and version checks.',
    retry: 'homelab doctor',
  }
  return {
    message: `${tool} is missing from PATH.`,
    resolution: install[tool],
    effect: 'Installing software or editing PATH changes this computer.',
    retry: 'homelab doctor',
  }
}

export async function requireTools(io: IO, available: typeof executable, preview: boolean, tools = required) {
  const missing = []
  for (const tool of tools) {
    const status = toolStatus(tool, available)
    if (status !== 'found') missing.push(missingTool(tool, status))
    else if (tool === 'op') {
      const issue = await compatibility(io, preview)
      if (issue) missing.push(issue)
    }
  }
  if (missing.length) throw new Stop(missing.map(d => d.message).join(' '), 'prerequisite', 4, {
    resolution: missing.map(d => d.resolution).join(' '), effect: missing[0].effect, retry: missing[0].retry,
  })
}

export async function reviewReads(io: IO, scope: 'providers' | 'vaults', effect: string, approved: boolean,
  command: string, question?: string, title?: string) {
  if (approved) return
  const label = scope === 'providers' ? 'account checks' : '1Password vault checks'
  const prompt = question ?? (scope === 'providers' ? 'Check cloud accounts?' : 'Check 1Password and saved lab settings?')
  if (!io.interactive) throw new Stop('Approval required before ' + label + '.', 'input_required', 3, {
    resolution: 'Review what will be read first, then rerun with --allow-' + scope + '.',
    effect, retry: command + ' --allow-' + scope + (io.json ? ' --json' : io.nonInteractive ? ' --no-input' : ''),
  })
  io.note(effect, title)
  await io.confirm(prompt, { active: 'Yes, check', inactive: 'No, cancel' })
}

const accountChecks = [
  'Check GitHub, Cloudflare, Tailscale and your 1Password profile.',
  '1Password may prompt to unlock. Read-only check.',
].join('\n')

function formatToolStatus(status: string) {
  if (status === 'found' || status === 'setup flags found') return badge('ready', 'good')
  if (status === 'optional, absent') return badge('optional', 'muted')
  if (status === 'optional, inaccessible') return badge('optional, blocked', 'warn')
  if (status === 'inaccessible') return badge('blocked', 'bad')
  if (status === 'check flags') return badge('check flags', 'bad')
  return badge('missing', 'bad')
}

export async function doctor(io: IO, args: Data, available = executable): Promise<Result> {
  const diagnostics: (Guidance & { message: string })[] = []
  const tools = await io.working('Checking local command-line tools...', async () => {
    const tools = []
    for (const tool of [...required, ...Object.keys(optional)]) {
      const lookup = toolStatus(tool, available)
      const found = lookup === 'found'
      const needed = required.includes(tool)
      const version = found && versions[tool] ? (await probe(io, tool, versions[tool])).split('\n')[0]
        .match(/\b[vV]?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)/)?.[1] : undefined
      const issue = found && tool === 'op' ? await compatibility(io, false) :
        !found && needed ? missingTool(tool, lookup) : undefined
      if (issue) diagnostics.push(issue)
      let status: string = lookup
      if (!found && !needed) status = lookup === 'missing' ? 'optional, absent' : 'optional, inaccessible'
      if (found && tool === 'op') status = issue ? 'check flags' : 'setup flags found'
      tools.push({ tool, purpose: optional[tool] ?? 'setup', required: needed, available: found, version, status })
    }
    return tools
  })
  let repo, domain
  if (!args['tools-only']) {
    try {
      const target = await selection(io, args.repo)
      repo = target?.repo
      if (target?.local) {
        domain = readDomain(io.cwd).trim()
        if (!domainPattern.test(domain)) throw new Stop('Invalid config/domain.')
      }
    } catch (error) {
      const detail = io.diagnostics.capture('Check the selected lab', error)
      diagnostics.push({
        message: detail,
        resolution: copy.switchRepoHint,
        effect: 'Checks the saved repository and optional local checkout.',
        retry: 'homelab doctor' + io.repoFlag,
      })
    }
  }

  const services: Record<string, string> = { gh: 'GitHub', cf: 'Cloudflare', tailscale: 'Tailscale', op: '1Password' }
  const providers: { tool: string, ok: boolean }[] = []
  if (args.providers && !diagnostics.length) {
    await reviewReads(io, 'providers', accountChecks, args['allow-providers'], retry, 'Check account sign-ins?', 'Sign-in check (read-only)')
    for (const [tool, identity] of Object.entries(signIns)) {
      const spin = io.spin(tool === 'op' ? 'Waiting for 1Password unlock...' : `Checking ${services[tool]}...`)
      try {
        await identity(io)
        providers.push({ tool, ok: true })
        spin.done(`${services[tool]} signed in`)
      } catch (err) {
        spin.fail(`${services[tool]} needs attention`)
        if (!(err instanceof Stop && err.guidance)) throw err
        providers.push({ tool, ok: false })
        diagnostics.push({ message: err.message, ...err.guidance })
      }
    }
  }
  const issues = diagnostics.map(d => d.message)
  // Keep data.next strictly plain text (no ANSI escapes) for --json consumers.
  const nextData = issues.length
    ? 'Fix the items above, then run homelab doctor' + io.repoFlag + (args.providers ? ' --providers' : '') + ' again.'
    : !repo && !args['tools-only'] ? copy.doctorNoRepo
      : 'Run homelab init' + io.repoFlag + ' to review your setup plan.'
  const nextText = issues.length || args.providers || args['tools-only'] || !repo
    ? nextData
    : section('Next steps', [
        '  homelab init                 Set up vaults, cloud accounts and GitHub',
        '  homelab doctor --providers   Test sign-ins first (1Password may unlock)',
      ])
  const title = issues.length
    ? `${issues.length} ${issues.length === 1 ? 'check needs' : 'checks need'} attention`
    : args.providers ? 'Tools and accounts are ready' : 'Local tools are ready'
  const subtitle = [repo, domain, 'Node ' + process.version].filter(Boolean).join(' · ')
  const lines = [
    heading(title, subtitle),
    table(['TOOL', 'USED FOR', 'VERSION', 'STATUS'],
      tools.map(t => [t.tool, t.purpose, t.version, formatToolStatus(t.status)])),
    providers.length
      ? table(['ACCOUNT', 'STATUS'], providers.map(p => [services[p.tool], p.ok ? badge('ready', 'good') : badge('check sign-in', 'bad')]))
      : 'Account sign-ins were not checked.',
    ...diagnostics.map(d => d.message + '\n' + instructions(d)),
    nextText,
  ]
  return { data: { node: process.version, repo, domain, tools, providers, issues, diagnostics, next: nextData },
    text: lines.join('\n\n'), exit: issues.length ? 4 : 0 }
}
