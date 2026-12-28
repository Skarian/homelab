import { domainPattern, executable, install, instructions, IO, readDomain, Stop, type Data, type Guidance } from './io.mts'
import { manualSession, retry, sessionRetry, signIns } from './sessions.mts'
import { table, type Result } from './output.mts'

const required = ['git', 'op', 'gh', 'cf', 'tailscale', 'ssh-keygen']
const optional: Record<string, string> = {
  rclone: 'Drive consent', openssl: 'staging TLS', lego: 'automatic staging TLS', ssh: 'VM login', npm: 'CLI updates',
}
const versions: Record<string, string[]> = {
  git: ['--version'], gh: ['--version'], op: ['--version'], openssl: ['version'], lego: ['--version'], rclone: ['--version'],
}

// Probe help locally rather than inferring support from the latest release.
// No account commands, package managers or update checks in this path.
const opReads = [['user', 'get', '--me'], ['item', 'list', '--include-archive'], ['item', 'get', '--reveal']]
const opWrites = [['item', 'create', '--reveal'], ['item', 'edit', '--reveal'], ['service-account', 'create', '--raw', '--vault']]

function probe(io: IO, tool: string, args: string[]) {
  try {
    return io.run(tool, args, { timeout: 5, env: { OP_BIOMETRIC_UNLOCK_ENABLED: 'false', OP_CACHE: 'false' } })
  } catch { return '' }
}

function compatibility(io: IO, preview: boolean) {
  for (const [kind, action, ...flags] of preview ? opReads : [...opReads, ...opWrites]) {
    const help = probe(io, 'op', [kind, action, '--help'])
    const missing = flags.filter(flag => !new RegExp('(?:^|\\s)' + flag + '(?:\\s|=|$)').test(help))
    if (missing.length) return {
      message: `Cannot confirm op ${kind} ${action} supports ${missing.join(' and ')}.`,
      resolution: `Check op ${kind} ${action} --help and the selected op executable. Only change versions if the required options are missing.`,
      effect: 'The help check is local. Replacing 1Password CLI changes this computer and requires owner approval.',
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
    message: `${tool} is on PATH but inaccessible to this process.`,
    resolution: `Check ${tool} access in the owner's normal terminal before considering software changes.`,
    effect: 'The local check uses help and version commands only. No account access.',
    retry: 'homelab doctor',
  }
  return {
    message: `${tool} is missing from PATH.`, resolution: install[tool],
    effect: 'Changing PATH or installing software affects this computer. Review the options with the owner first.',
    retry: 'homelab doctor',
  }
}

export function requireTools(io: IO, available: typeof executable, preview: boolean, tools = required) {
  const missing = []
  for (const tool of tools) {
    const status = toolStatus(tool, available)
    if (status !== 'found') missing.push(missingTool(tool, status))
    else if (tool === 'op') {
      const issue = compatibility(io, preview)
      if (issue) missing.push(issue)
    }
  }
  if (missing.length) throw new Stop(missing.map(d => d.message).join(' '), 'prerequisite', 4, {
    resolution: missing.map(d => d.resolution).join(' '), effect: missing[0].effect, retry: missing[0].retry,
  })
}

export async function reviewReads(io: IO, scope: 'providers' | 'vaults', effect: string, approved: boolean, command: string) {
  if (approved) return
  const label = scope === 'providers' ? 'provider checks' : 'lab vault checks'
  if (!io.interactive) throw new Stop('Owner approval required for ' + label + '.', 'input_required', 3, {
    resolution: 'Explain this batch and ask the owner first. Only after approval add --allow-' + scope + '.',
    effect, retry: command + ' --allow-' + scope + (io.json ? ' --json' : io.nonInteractive ? ' --no-input' : ''),
  })
  io.log(effect)
  await io.confirm('Proceed with ' + label + '?')
}

const accountChecks = 'Check GitHub and Cloudflare account access, the Tailscale connection and the current 1Password user. ' +
  'No vault listings, item reads or settings changes. '

export async function doctor(io: IO, args: Data, available = executable): Promise<Result> {
  io.noUnlock = !!args['no-unlock']
  const diagnostics: (Guidance & { message: string })[] = []
  const tools = [...required, ...Object.keys(optional)].map(tool => {
    const lookup = toolStatus(tool, available)
    const found = lookup === 'found'
    const needed = required.includes(tool)
    const version = found && versions[tool] ? probe(io, tool, versions[tool]).split('\n')[0]
      .match(/\b[vV]?(\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?)/)?.[1] : undefined
    const issue = found && tool === 'op' ? compatibility(io, false) :
      !found && needed ? missingTool(tool, lookup) : undefined
    if (issue) diagnostics.push(issue)
    let status: string = lookup
    if (!found && !needed) status = lookup === 'missing' ? 'optional, absent' : 'optional, inaccessible'
    if (found && tool === 'op') status = issue ? 'check flags' : 'setup flags found'
    return { tool, purpose: optional[tool] ?? 'setup', required: needed, available: found, version, status }
  })
  let repo, domain
  if (!args['tools-only']) {
    try {
      repo = io.checkout()
      const local = readDomain(io.cwd).trim()
      if (!domainPattern.test(local)) throw new Stop('Invalid config/domain.')
      domain = local
    } catch {
      diagnostics.push({ message: 'Could not verify the local checkout.',
        resolution: 'Run inside the trusted lab clone with a GitHub origin and a regular config/domain.',
        effect: 'Checks the local Git origin and domain file only.', retry: 'homelab doctor' })
    }
  }

  const providers: { tool: string, ok: boolean }[] = []
  if (io.noUnlock && !io.hasManualSession()) diagnostics.push({ message: manualSession.message, ...manualSession.guidance })
  if (args.providers && !diagnostics.length) {
    const mode = io.noUnlock ? 'Use only an existing manual 1Password CLI session. Desktop unlock is disabled.' :
      '1Password may ask you to unlock and authorize this terminal.'
    await reviewReads(io, 'providers', accountChecks + mode, args['allow-providers'], io.noUnlock ? sessionRetry : retry)
    for (const [tool, identity] of Object.entries(signIns)) {
      try {
        identity(io)
        providers.push({ tool, ok: true })
      } catch (err) {
        if (!(err instanceof Stop && err.guidance)) throw err
        providers.push({ tool, ok: false })
        diagnostics.push({ message: err.message, ...err.guidance })
      }
    }
  }
  const issues = diagnostics.map(d => d.message)
  const next = issues.length ? 'Review the fixes with the owner before making changes. Do not inspect vaults to diagnose sign-in.' :
    args.providers ? 'Use homelab init' + (io.noUnlock ? ' --no-unlock' : '') + ' for a guided plan. Review provider settings and vault reads before applying changes.' :
      args['tools-only'] ? 'Run homelab doctor from the lab checkout.' :
        'Review the next batch with the owner before running it.\n' +
        '  homelab doctor --providers   Check sign-ins only. 1Password may ask to unlock.\n' +
        '  homelab doctor --providers --no-unlock   Use an existing manual op session without desktop prompts.\n' +
        '  homelab init                 Review provider settings, lab vault reads and changes in one session.'
  const lines = ['Local checks  Node ' + process.version + (repo ? ' · ' + repo + (domain ? ' · ' + domain : '') : ''),
    table(['TOOL', 'NEEDED FOR', 'VERSION', 'STATUS'], tools.map(t => [t.tool, t.purpose, t.version, t.status])),
    providers.length ? table(['ACCOUNT', 'SIGN-IN'], providers.map(p => [p.tool, p.ok ? 'verified' : 'unverified'])) :
      'Provider sign-ins unchecked. No accounts or vaults accessed.',
    ...diagnostics.map(d => d.message + '\n' + instructions(d)), next]
  return { data: { node: process.version, repo, domain, tools, providers, issues, diagnostics, next },
    text: lines.join('\n\n'), exit: issues.length ? 4 : 0 }
}
