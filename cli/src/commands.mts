import { launchCopy } from './setup/launch-copy.mts'
import { standaloneCopy as copy } from './setup/standalone-copy.mts'
import { preflightCopy } from './setup/preflight-copy.mts'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Stop, usage, type Data } from './io.mts'
import { colors, fields, heading, section, wrap, type Result } from './output.mts'

export const versions = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const globalOptions = ['help', 'json', 'no-input']
const common = ['repo']
const write = ['repo', 'yes']
const reads = ['allow-providers', 'allow-vaults']
const plan = [...common, 'staging', 'domain', 'dry-run', ...reads]
const power = ['repo', 'dry-run', 'confirm']
const options: Record<string, [string, string]> = {
  help: ['', 'Show help for this command'],
  json: ['', 'Print one JSON result without prompts'],
  'no-input': ['', 'Stop if a prompt needs input'],
  repo: ['OWNER/REPO', copy.repoFlagHelp],
  new: ['NAME', 'Create a public repository for a new lab under your GitHub account'],
  staging: ['', 'Include the staging environment'],
  'review-policy': ['', 'Recheck Tailscale rules with a fresh setup key'],
  domain: ['DOMAIN', 'Active Cloudflare domain for first setup'],
  all: ['', 'Rotate all groups, including browser steps'],
  resume: ['ID', 'Resume a rotation from credentials status'],
  'dry-run': ['', 'Preview changes without applying them'],
  yes: ['', 'Skip confirmation for this command'],
  live: ['', 'Contact each verified host through PDM'],
  host: ['HOST', 'Limit results to one host'],
  confirm: ['TOKEN', 'Approve the exact preview from --dry-run'],
  user: ['LOGIN', 'Sign in as this guest user'],
  alias: ['ALIAS', 'Host alias from your SSH config'],
  vm: ['VM', 'Select a VM by name or numeric ID'],
  source: ['HOST', 'Original host, including retired hosts'],
  snapshot: ['POINT', 'Exact vm/ID/timestamp snapshot to restore'],
  prepare: ['', 'Save a private restore request for 1 hour'],
  to: ['HOST', 'Destination host for the restored copy'],
  id: ['ID', 'New unused VM ID on the destination host'],
  storage: ['STORE', 'Destination Proxmox datastore'],
  minutes: ['N', 'Keep staging open 1 to 300 min (default 300)'],
  revision: ['SHA', 'Reviewed commit on main (default HEAD)'],
  run: ['ID', 'GitHub Actions run ID'],
  attempt: ['N', 'Read an earlier workflow attempt'],
  lab: ['', 'Include private lab errors from the enrollment service'],
  r2: ['', 'Read private Cloudflare R2 logs for this run'],
  command: ['ID', 'Show one command by its 12-character log ID'],
  check: ['', 'Check for a newer CLI without installing'],
  'tools-only': ['', 'Check installed tools from any folder'],
  providers: ['', 'Check GitHub, Cloudflare, Tailscale and 1Password'],
  'allow-providers': ['', 'Approve checking cloud accounts for this run'],
  'allow-vaults': ['', 'Approve reading 1Password lab items for this run'],
}

interface Command {
  name: string
  summary: string
  flags: string[]
  positional?: string
}

export const commands: Command[] = [
  { name: 'init', summary: copy.helpSummary, flags: [...plan, 'new', 'review-policy'] },
  { name: 'connect', summary: copy.connectSummary, flags: ['dry-run', 'allow-providers'], positional: '[OWNER/REPO]' },
  { name: 'preflight', summary: preflightCopy.summary, flags: [...common, 'dry-run', ...reads] },
  { name: 'activate', summary: launchCopy.activateSummary, flags: [...common, 'dry-run', ...reads] },
  { name: 'doctor', summary: 'Check local tools, repo and optional sign-ins', flags: ['repo', 'tools-only', 'providers', 'allow-providers'] },
  { name: 'logs', summary: 'Read the latest CLI failure or trace a lab incident', flags: [...common, 'command', 'run', 'attempt', 'lab', 'r2', ...reads] },
  { name: 'usb download', summary: 'Download and verify the installer ISO', flags: ['dry-run', 'yes'], positional: '[FILE.iso]' },
  { name: 'usb verify', summary: 'Verify an ISO against the latest release', flags: [], positional: '[FILE.iso]' },
  { name: 'enrollment status', summary: 'Check enrollment gate, USB URL and hosts', flags: [...common, ...reads] },
  { name: 'enrollment open', summary: 'Allow host installs and clear lockouts', flags: [...write, 'dry-run', ...reads] },
  { name: 'enrollment close', summary: 'Block new installs and cancel unused grants', flags: [...write, 'dry-run', ...reads] },
  { name: 'status', summary: 'Show host health, jobs and dashboard links', flags: [...common, 'live'] },
  { name: 'health', summary: 'Check outages, backups and stale reports', flags: [...common, 'host', 'live'] },
  { name: 'host add', summary: launchCopy.addSummary, flags: [...common, 'dry-run', 'allow-providers'], positional: 'HOST' },
  { name: 'host list', summary: 'List enrolled and pending hosts', flags: common },
  { name: 'host inspect', summary: 'Show hardware and guests on one host', flags: common, positional: 'HOST' },
  { name: 'host capacity', summary: 'Show CPU, memory and free storage', flags: common, positional: '[HOST]' },
  { name: 'host devices', summary: 'List disks, network, PCI and USB devices', flags: common, positional: 'HOST' },
  { name: 'host shutdown', summary: 'Preview guests and shut down a host', flags: power, positional: 'HOST' },
  { name: 'host reboot', summary: 'Preview guests and reboot a host', flags: power, positional: 'HOST' },
  { name: 'vm list', summary: 'List running and stopped VMs', flags: [...common, 'host'] },
  { name: 'vm inspect', summary: 'Show VM hardware, state and pending changes', flags: [...common, 'host'], positional: 'VM' },
  ...['start', 'stop', 'reboot'].map(action => ({ name: 'vm ' + action, positional: 'VM',
    summary: action === 'stop' ? 'Shut down a VM gracefully' : action === 'start' ? 'Start a stopped VM' : 'Restart a running VM',
    flags: [...power, 'host'] })),
  { name: 'vm ssh', summary: 'Open an SSH session to a running VM', flags: [...common, 'host', 'alias', 'user'], positional: 'VM' },
  { name: 'backup list', summary: 'List recorded backup snapshots', flags: [...common, 'source', 'vm'] },
  { name: 'backup history', summary: 'Show backup, restore and retirement events', flags: [...common, 'source', 'vm'] },
  { name: 'backup restore', summary: 'Restore a backup as an isolated VM copy', positional: 'VM',
    flags: [...write, 'dry-run', 'prepare', 'source', 'to', 'id', 'storage', 'snapshot'] },
  { name: 'backup approve', summary: 'Review and start a prepared restore request', positional: 'REQUEST', flags: write },
  { name: 'alerts list', summary: 'Show active alerts and recent changes', flags: common },
  { name: 'alerts mute', summary: 'Pause alert emails while monitoring stays on', flags: write },
  { name: 'alerts resume', summary: 'Turn alert emails back on', flags: write },
  { name: 'credentials status', summary: 'Preview missing settings or pending rotation', flags: [...common, 'staging', 'domain', ...reads] },
  { name: 'credentials rotate', summary: 'Rotate lab credentials and verify access', positional: '[GROUP ...]',
    flags: [...common, 'staging', 'all', 'resume', 'dry-run', 'yes', ...reads] },
  { name: 'feature list', summary: 'Show optional features and what each one needs', flags: common },
  { name: 'feature enable', summary: 'Turn on a feature and run Deploy', positional: 'NAME', flags: [...common, 'host', 'dry-run', 'allow-vaults'] },
  { name: 'staging start', summary: 'Start a temporary backup rehearsal', flags: [...write, 'minutes', 'revision'] },
  { name: 'staging status', summary: 'List active staging rehearsals and run URLs', flags: common },
  { name: 'staging stop', summary: 'Stop a staging rehearsal early', flags: [...write, 'run'] },
  { name: 'update', summary: 'Check for or install a newer homelab CLI', flags: ['check'] },
  { name: 'version', summary: 'Show the installed CLI version', flags: [] },
  { name: 'completion', summary: 'Print shell completions (bash/zsh/fish/ps)', positional: 'SHELL', flags: [] },
]

export const rotationGroups = ['access', 'cloudflare', 'tailscale', 'platform', 'github', 'vault', 'drive', 'staging', 'certificate']
export const featureNames = ['dashboards', 'platform', 'sso', 'power', 'vm-backup', 'monitoring', 'staging']
const flagsFor = (c: Command) => [...(c.name === 'vm ssh' ? ['help'] : globalOptions), ...c.flags]
const usageFor = (c: Command) => c.name + (c.positional ? ' ' + c.positional : '')
const groups = [...new Set(commands.map(c => c.name.split(' ')[0]))]

const sections = [
  ['Set up your lab', ['init', 'connect', 'doctor', 'preflight', 'activate', 'credentials']],
  ['Install and enroll a host', ['usb', 'enrollment']],
  ['Turn on features', ['feature']],
  ['Monitor your lab', ['status', 'health', 'alerts', 'logs']],
  ['Hosts', ['host']],
  ['Virtual machines', ['vm']],
  ['Backups and recovery', ['backup']],
  ['Staging rehearsals', ['staging']],
  ['CLI tools', ['update', 'version', 'completion']],
] as const

const aliases: Record<string, string> = {
  hosts: 'host list',
  vms: 'vm list',
  backups: 'backup list',
  alert: 'alerts list',
  'vm shutdown': 'vm stop',
  'vm restart': 'vm reboot',
  'host stop': 'host shutdown',
  'host restart': 'host reboot',
  features: 'feature list',
  setup: 'init',
  check: 'doctor',
}

function distance(a: string, b: string) {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = i - 1
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const next = dp[j]
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1])
      prev = next
    }
  }
  return dp[b.length]
}

function suggest(input: string): string | undefined {
  if (!input || input.length > 40) return undefined
  const lower = input.toLowerCase()
  if (aliases[lower]) return aliases[lower]
  let best: string | undefined, score = 3
  for (const cmd of commands) {
    const d = distance(lower, cmd.name)
    if (d < score) { score = d; best = cmd.name }
  }
  return best
}

function commandList(entries: Command[]) {
  const c = colors()
  const width = Math.max(...entries.map(e => usageFor(e).length))
  const pad = ' '.repeat(2 + width + 2)
  return entries.map(e => {
    const lead = '  ' + c.cyan(usageFor(e).padEnd(width)) + '  '
    if (2 + width + 2 + e.summary.length <= 80) return lead + e.summary
    const lines = wrap(e.summary, 80, pad).split('\n')
    lines[0] = lead + lines[0].slice(pad.length)
    return lines.join('\n')
  }).join('\n')
}

export function help(name: string): Result {
  const match = commands.find(c => c.name === name)
  const entries = commands.filter(c => !name || c === match || c.name.startsWith(name + ' '))
  usage(entries.length, 'Unknown command. Run homelab --help to see available commands.')
  const flags = match ? flagsFor(match) : globalOptions
  const description = flags.map(f => ['--' + f + (options[f][0] ? ' ' + options[f][0] : ''),
    name === 'feature enable' && f === 'host' ? 'Enrolled host for a new platform VM' : options[f][1]])
  const text: string[] = []
  if (match) {
    text.push(heading('homelab ' + usageFor(match) + ' [options]', match.summary + '.'))
  } else if (name) {
    text.push(heading('homelab ' + name + ' <command> [options]'), commandList(entries))
  } else {
    text.push(
      heading('Homelab CLI ' + versions.version, 'Set up and run your Proxmox lab from one terminal.'),
      'New lab? Run homelab init. Already set up? Run homelab connect.\nUse homelab doctor to check your tools or homelab <command> --help for details.',
    )
    for (const [title, areas] of sections) {
      const rows = areas.flatMap(area => entries.filter(c => c.name.split(' ')[0] === area))
      text.push(section(title, [commandList(rows)]))
    }
  }
  if (name === 'credentials rotate') text.push(section('Groups', [
    wrap(rotationGroups.join(', '), 80, '  '),
    '',
    wrap('With no group, rotates routine credentials or resumes an unfinished rotation. Add --staging to include staging.', 80, '  '),
  ]))
  if (name === 'feature enable') text.push(section('Features', [wrap(featureNames.join(', '), 80, '  '), '',
    wrap('Also turns on the features it needs. If a management or backup VM has no host yet, opens a pull request that assigns one and stops. Merge it, wait for Deploy, then run the same command again.', 80, '  '), '',
    wrap('Run it again after any interruption. If Deploy fails, the new switches go back to off.', 80, '  ')]))
  if (name === 'doctor') text.push(wrap('Checks local tools and your lab selection. Add --providers to also test GitHub, Cloudflare, Tailscale and 1Password sign-ins.', 80))
  if (name === 'init' || name === 'connect') text.push(wrap(copy.switchRepoHint, 80))
  if (name === 'update') text.push(wrap(copy.updateCliOnlyHint, 80))
  if (name === 'health') text.push(wrap('Exits with code 4 if any host is unhealthy, stale, pending enrollment, or if no hosts are declared yet.', 80))
  if (name === 'logs') text.push(wrap('Every command keeps a private local log. Shows the latest one that failed or did not finish, otherwise the latest. Use --command ID for a specific one. Use --lab for recent private errors or --run ID for the GitHub jobs and failed steps. Add --r2 to read private files for that run with your Cloudflare login. Defaults to the latest attempt.', 80))
  if (name.startsWith('usb ')) text.push(wrap('Defaults to homelab-installer.iso in this folder and checks it against the public GitHub release. Flashing a USB drive is separate.', 80))
  if (name.startsWith('enrollment ')) text.push(wrap('Review the USB address and host generations before opening enrollment. Enter the rotating code directly on the machine.', 80))
  else if (match?.flags.includes('allow-vaults')) text.push(wrap('Asks separately before checking cloud accounts, reading managed 1Password items, and applying changes. A preview stops before writes.', 80))
  if (match?.flags.includes('confirm')) text.push(wrap('Run with --dry-run first to inspect affected guests and get a 15-minute --confirm token.', 80))
  if (name === 'backup restore') text.push(section('Example', [
    '  The restored VM is powered off with its network disconnected.',
    '  homelab backup restore 302 --source first --snapshot vm/302/2026-12-23T02:32:41Z --to second --id 402 --storage local-lvm',
  ]))
  text.push(section('Options', [fields(Object.fromEntries(description), '  ', 80)]))
  return { data: { name, commands: entries, options: Object.fromEntries(description) }, text: text.join('\n\n') }
}

export function parse(argv: string[]) {
  const definitions: Record<string, {type: 'string' | 'boolean', short?: string}> = {}
  for (const [name, [param]] of Object.entries(options)) definitions[name] = { type: param ? 'string' : 'boolean' }
  definitions.help.short = 'h'
  definitions.version = { type: 'boolean', short: 'V' }
  let parsed
  try { parsed = parseArgs({ args: argv, options: definitions, tokens: true, strict: true, allowPositionals: true }) }
  catch (error) {
    // Unknown arguments can be pasted credentials. Only quote known option names.
    const err = error as NodeJS.ErrnoException
    const option = err.message.match(/^Option '--([a-z-]+)/)?.[1]
    if (err.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && option && Object.hasOwn(definitions, option)) {
      const hint = definitions[option].type === 'boolean' ? 'takes no value.' :
        'needs a value. If it begins with a dash, use --' + option + '=VALUE.'
      throw new Stop('--' + option + ' ' + hint, 'usage', 2)
    }
    if (err.code !== 'ERR_PARSE_ARGS_UNKNOWN_OPTION' && err.code !== 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') throw error
    throw new Stop('Unknown option. Run homelab --help to see valid options.', 'usage', 2)
  }
  const seen = new Set<string>()
  for (const token of parsed.tokens) {
    if (token.kind === 'option') {
      usage(!seen.has(token.name), 'Use --' + token.name + ' only once.')
      usage(token.value !== '', '--' + token.name + ' needs a value.')
      seen.add(token.name)
    }
  }
  const args: Data = parsed.values, parts = parsed.positionals
  if (parts[0] === 'help') { parts.shift(); args.help = true }
  if (args.version) {
    usage(!parts.length, 'Use homelab --version.')
    parts.push('version')
    delete args.version
  }
  const head = parts.shift() || ''
  const group = commands.some(c => c.name.startsWith(head + ' '))
  const name = group && parts.length ? head + ' ' + parts.shift() : head
  const def = commands.find(c => c.name === name)
  const positional = def?.positional
  const validCount = positional === '[GROUP ...]' || (positional?.startsWith('[') ? parts.length <= 1 :
    parts.length === (positional ? 1 : 0))
  if (args.help || (!def && (!name || (group && name === head)))) {
    usage(!parts.length || validCount, 'Use homelab help followed by a command name.')
    return { name, args, parts, help: true }
  }
  if (!def) {
    const hint = suggest(name)
    throw new Stop(hint ? `Unknown command. Did you mean homelab ${hint}?` :
      'Unknown command. Run homelab ' + (group ? head + ' ' : '') + '--help to see available commands.', 'usage', 2)
  }
  usage(Object.keys(args).every(k => flagsFor(def).includes(k)) && validCount,
    'Usage  homelab ' + usageFor(def) + ' [options]\nRun homelab ' + name + ' --help for options.')
  usage(!(args.providers && args['tools-only']), 'Choose either --tools-only or --providers.')
  usage(!args.new || !args.repo, 'Choose either --new or --repo.')
  usage(name !== 'doctor' || !args['allow-providers'] || args.providers, 'Use --allow-providers only with doctor --providers.')
  return { name, args, parts, help: false }
}

export function completion(shell: string): Result {
  const words = (name: string) => commands.filter(c => c.name.startsWith(name + ' ')).map(c => c.name.split(' ')[1])
  const spec: Record<string, string[]> = { '': groups }
  for (const group of groups) if (words(group).length) spec[group] = words(group)
  for (const c of commands) spec[c.name] = [...flagsFor(c).map(k => '--' + k), ...(c.name === 'credentials rotate' ? rotationGroups : c.name === 'feature enable' ? featureNames : [])]
  const subcommands = groups.filter(group => words(group).length)
  spec.completion.push('bash', 'zsh', 'fish', 'powershell')
  let script = ''
  if (shell === 'fish') {
    script = Object.entries(spec).map(([key, options]) => {
      const count = key ? key.split(' ').length + 1 : 1
      const test = key ? `test (count (commandline -opc)) -ge ${count}; and test (string join " " (commandline -opc)[2..${count}]) = "${key}"` +
        (subcommands.includes(key) ? ' ; and test (count (commandline -opc)) -eq 2' : '') : 'test (count (commandline -opc)) -eq 1'
      return `complete -c homelab -f -n '${test}' -a "${options.join(' ')}"`
    }).join('\n')
  } else if (shell === 'powershell') {
    script = [
      'Register-ArgumentCompleter -CommandName homelab -Native -ScriptBlock {',
      '  param($wordToComplete, $commandAst, $cursorPosition)',
      '  $tokens = @($commandAst.CommandElements | Where-Object { $_.Extent.EndOffset -le ($cursorPosition - $wordToComplete.Length) })',
      '  $prefix = [string]$tokens[1]',
      `  if ($tokens.Count -gt 2 -and $prefix -in ('${subcommands.join("', '")}')) { $prefix += ' ' + $tokens[2] }`,
      '  $choices = @{', ...Object.entries(spec).map(([k, v]) => `    '${k}' = '${v.join(' ')}'`),
      '  }', '  ($choices[$prefix] -split " ") | Where-Object { $_ -like "$wordToComplete*" }', '}',
    ].join('\n')
  } else {
    usage(['bash', 'zsh'].includes(shell), 'Use bash, zsh, fish or powershell.')
    const bash = shell === 'bash'
    script = ['_homelab() {', '  local key="" choices',
      bash ? '  if ((COMP_CWORD > 1)); then key="${COMP_WORDS[1]}"; fi' : '  if ((CURRENT > 2)); then key="$words[2]"; fi',
      `  case "$key" in ${subcommands.join('|')})`,
      bash ? '    if ((COMP_CWORD > 2)); then key="$key ${COMP_WORDS[2]}"; fi' : '    if ((CURRENT > 3)); then key="$key $words[3]"; fi',
      '  ;; esac',
      '  case "$key" in', ...Object.entries(spec).map(([k, v]) => `    '${k}') choices='${v.join(' ')}' ;;`),
      '  esac', bash ? '  COMPREPLY=( $(compgen -W "$choices" -- "${COMP_WORDS[COMP_CWORD]}") )' : '  compadd -- ${=choices}',
      '}', bash ? 'complete -F _homelab homelab' : 'compdef _homelab homelab',
    ].join('\n')
  }
  return { data: { shell, script }, text: script }
}
