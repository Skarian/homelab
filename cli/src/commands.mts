import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { Stop, usage, type Data } from './io.mts'
import { fields, type Result } from './output.mts'

export const versions = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const globalOptions = ['help', 'json', 'no-input']
const common = ['repo']
const write = ['repo', 'yes']
const reads = ['allow-providers', 'allow-vaults']
const plan = ['staging', 'domain', 'dry-run', 'no-unlock', ...reads]
const power = ['repo', 'dry-run', 'confirm']
const options: Record<string, [string, string]> = {
  help: ['', 'Show usage and command options'],
  json: ['', 'Emit one JSON result without prompting'],
  'no-input': ['', 'Do not prompt for input'],
  repo: ['OWNER/REPO', 'Select a GitHub fork instead of the current Git origin'],
  staging: ['', 'Include the isolated staging environment'],
  domain: ['DOMAIN', 'Select an active zone during first setup'],
  all: ['', 'Rotate every applicable group, including consent-based credentials'],
  resume: ['ID', 'Continue only the saved rotation shown by credentials status. Never start a new one.'],
  'dry-run': ['', 'Show the proposed changes without applying them'],
  yes: ['', 'Approve this request without prompting'],
  live: ['', 'Also probe each verified remote through PDM'],
  host: ['HOST', 'Limit discovery to a single enrolled host'],
  confirm: ['TOKEN', 'Approve the specific inventory from a power dry run'],
  user: ['LOGIN', 'SSH as this guest user'],
  alias: ['ALIAS', 'Use this trusted SSH alias instead of the VM name'],
  vm: ['VM', 'Select a VM name or numeric ID'],
  source: ['HOST', 'Original PBS namespace, including retired hosts'],
  snapshot: ['POINT', 'Exact vm/ID/timestamp from backup list or PBS'],
  prepare: ['', 'Save a private, one-hour request for a separate owner approval'],
  to: ['HOST', 'Destination host for the isolated copy'],
  id: ['ID', 'New and unused VM ID'],
  storage: ['STORE', 'Destination Proxmox datastore ID'],
  minutes: ['N', 'Hold staging for 1–300 minutes (default 300)'],
  revision: ['SHA', 'Reviewed commit on main, defaulting to the dispatch revision'],
  run: ['ID', 'Select an active staging run'],
  check: ['', 'Report available updates without installing'],
  'tools-only': ['', 'Check programs without looking for a lab checkout'],
  providers: ['', 'Check signed-in accounts only, with approval. 1Password may unlock.'],
  'no-unlock': ['', 'Require an existing manual 1Password CLI session. Disable desktop prompts for this command.'],
  'allow-providers': ['', 'Owner approved the indicated provider checks for this invocation'],
  'allow-vaults': ['', 'Owner approved lab discovery including managed 1Password items for this invocation'],
}

interface Command {
  name: string
  summary: string
  flags: string[]
  positional?: string
}

export const commands: Command[] = [
  { name: 'init', summary: 'Set up or reconcile the current fork and its vaults', flags: plan },
  { name: 'doctor', summary: 'Check local tools and checkout. Provider checks are opt-in.', flags: ['tools-only', 'providers', 'allow-providers', 'no-unlock'] },
  { name: 'usb download', summary: 'Download and verify the public installer without writing a USB drive', flags: ['dry-run', 'yes'], positional: '[FILE.iso]' },
  { name: 'usb verify', summary: 'Check an existing ISO against the current public release', flags: [], positional: '[FILE.iso]' },
  { name: 'enrollment status', summary: 'Show the trusted installer URL, enrollment gate and host generations', flags: [...common, ...reads] },
  { name: 'enrollment open', summary: 'Allow eligible installs with a fresh code and reset a lockout', flags: [...write, 'dry-run', ...reads] },
  { name: 'enrollment close', summary: 'Block new installs and cancel unspent grants', flags: [...write, 'dry-run', ...reads] },
  { name: 'status', summary: 'Summarize host reports, jobs and dashboard URLs', flags: [...common, 'live'] },
  { name: 'health', summary: 'Check host health, backups and incidents (exit 4 if unhealthy or unknown)', flags: [...common, 'host', 'live'] },
  { name: 'host list', summary: 'List enrolled and pending hosts', flags: common },
  { name: 'host inspect', summary: 'Show live hardware and guest summary', flags: common, positional: 'HOST' },
  { name: 'host capacity', summary: 'Inspect compute commitments and physical free space on one or all verified hosts', flags: common, positional: '[HOST]' },
  { name: 'host devices', summary: 'List disks, network interfaces, PCI and USB devices', flags: common, positional: 'HOST' },
  { name: 'host shutdown', summary: 'Review and request a host shutdown', flags: power, positional: 'HOST' },
  { name: 'host reboot', summary: 'Review and request a host reboot', flags: power, positional: 'HOST' },
  { name: 'vm list', summary: 'List live VM inventory including stopped VMs', flags: [...common, 'host'] },
  { name: 'vm inspect', summary: 'Inspect VM hardware, power and pending configuration', flags: [...common, 'host'], positional: 'VM' },
  ...['start', 'stop', 'reboot'].map(action => ({ name: 'vm ' + action, positional: 'VM',
    summary: 'Review and request a ' + (action === 'stop' ? 'graceful VM shutdown' : 'VM ' + action), flags: [...power, 'host'] })),
  { name: 'vm ssh', summary: 'Open an interactive OpenSSH session with guest host-key checks', flags: [...common, 'host', 'alias', 'user'], positional: 'VM' },
  { name: 'backup list', summary: 'List reported restore points from private history', flags: [...common, 'source', 'vm'] },
  { name: 'backup history', summary: 'Inspect backup, retirement and restore events', flags: [...common, 'source', 'vm'] },
  { name: 'backup restore', summary: 'Request an isolated, stopped copy of an encrypted backup', positional: 'VM',
    flags: [...write, 'dry-run', 'prepare', 'source', 'to', 'id', 'storage', 'snapshot'] },
  { name: 'backup approve', summary: 'Review and dispatch a pending private restore request as the owner', positional: 'REQUEST', flags: write },
  { name: 'alerts list', summary: 'Show active incidents and recent changes', flags: common },
  { name: 'alerts mute', summary: 'Mute email while leaving monitoring on', flags: write },
  { name: 'alerts resume', summary: 'Resume alert emails', flags: write },
  { name: 'credentials status', summary: 'Preview missing settings after provider and vault approval', flags: ['staging', 'domain', 'no-unlock', ...reads] },
  { name: 'credentials rotate', summary: 'Rotate routine credentials or the selected groups and verify rollout', positional: '[GROUP ...]', flags: ['staging', 'all', 'resume', 'dry-run', 'yes', 'no-unlock', ...reads] },
  { name: 'staging start', summary: 'Run a time-limited backup rehearsal', flags: [...write, 'minutes', 'revision'] },
  { name: 'staging status', summary: 'List active staging sessions', flags: common },
  { name: 'staging stop', summary: 'Request early teardown of one staging run', flags: [...write, 'run'] },
  { name: 'update', summary: 'Check or install a verified GitHub release', flags: ['check'] },
  { name: 'version', summary: 'Show the installed CLI version', flags: [] },
  { name: 'completion', summary: 'Generate completions for bash, zsh, fish or powershell', positional: 'SHELL', flags: [] },
]

export const rotationGroups = ['access', 'cloudflare', 'tailscale', 'platform', 'github', 'vault', 'drive', 'staging', 'certificate']
const flagsFor = (c: Command) => [...(c.name === 'vm ssh' ? ['help'] : globalOptions), ...c.flags]
const usageFor = (c: Command) => c.name + (c.positional ? ' ' + c.positional : '')
const groups = [...new Set(commands.map(c => c.name.split(' ')[0]))]

export function help(name: string): Result {
  const match = commands.find(c => c.name === name)
  const entries = commands.filter(c => !name || c === match || c.name.startsWith(name + ' '))
  usage(entries.length, 'Unknown command. Run homelab --help.')
  const flags = match ? flagsFor(match) : globalOptions
  const description = flags.map(f => ['--' + f + (options[f][0] ? ' ' + options[f][0] : ''), options[f][1]])
  const text = match ? [match.summary, 'Usage  homelab ' + usageFor(match) + ' [options]'] :
    ['Homelab  ' + versions.version, 'Usage  homelab ' + (name ? name + ' ' : '') + '<command> [options]',
      fields(Object.fromEntries(entries.map(c => [usageFor(c), c.summary])))]
  if (name === 'credentials rotate') text.push('Groups  ' + rotationGroups.join(', ') + '\nUse --all for all groups and add --staging to include staging.')
  if (name === 'doctor') text.push('Local checks never install or update tools. --providers checks GitHub, Cloudflare, Tailscale and 1Password sign-ins without listing vaults or reading items.')
  if (name.startsWith('usb ')) text.push('Defaults to homelab-installer.iso in the current directory. Uses the public upstream GitHub release. No sign-in or lab checkout required. Never writes to a device.')
  if (name.startsWith('enrollment ')) text.push('Review GitHub settings, then the 1Password setup receipt and deployment login. Check the domain and generations before opening enrollment. Never give your rotating code to an agent.')
  else if (match?.flags.includes('allow-vaults')) text.push('Review provider settings, then vault access, then the proposed changes. Even a preview reads managed items. Explain these batches to the owner before using approval flags. Read approvals cannot authorize writes.')
  if (match?.flags.includes('confirm')) text.push('Review --dry-run before changing power. Only the owner can authorize this action.')
  if (name === 'backup restore') text.push('Example  homelab backup restore 302 --source first --snapshot vm/302/2026-12-23T02:32:41Z --to second --id 402 --storage local-lvm')
  if (!name) text.push('Start with homelab doctor. Review each proposed batch with the owner before continuing.\nUse homelab <command> --help for details or homelab --version for the version.')
  text.push(fields(Object.fromEntries(description)))
  return { data: { name, commands: entries, options: Object.fromEntries(description) }, text: text.join('\n\n') }
}

export function parse(argv: string[]) {
  const definitions: Record<string, {type: 'string' | 'boolean', short?: string}> = {}
  for (const [name, [param]] of Object.entries(options)) definitions[name] = { type: param ? 'string' : 'boolean' }
  definitions.help.short = 'h'
  definitions.version = { type: 'boolean', short: 'V' }
  let parsed
  try { parsed = parseArgs({ args: argv, options: definitions, tokens: true, strict: true, allowPositionals: true }) }
  catch { throw new Stop('Unknown option or missing value. Run homelab --help.', 'usage', 2) }
  const seen = new Set<string>()
  for (const token of parsed.tokens) {
    if (token.kind === 'option') {
      usage(!seen.has(token.name) && token.value !== '', 'Duplicate or empty option. Use each option once.')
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
    usage(!parts.length || validCount, 'Unexpected help argument.')
    return { name, args, parts, help: true }
  }
  usage(def, 'Unknown command. Run homelab --help.')
  usage(Object.keys(args).every(k => flagsFor(def).includes(k)) && validCount,
    'Check the arguments with homelab ' + name + ' --help.')
  usage(!(args.providers && args['tools-only']), 'Choose either --tools-only or --providers.')
  usage(name !== 'doctor' || !args['allow-providers'] || args.providers, 'Use --allow-providers only with doctor --providers.')
  usage(name !== 'doctor' || !args['no-unlock'] || args.providers, 'Use --no-unlock with doctor --providers.')
  return { name, args, parts, help: false }
}

export function completion(shell: string): Result {
  const words = (name: string) => commands.filter(c => c.name.startsWith(name + ' ')).map(c => c.name.split(' ')[1])
  const spec: Record<string, string[]> = { '': groups }
  for (const group of groups) if (words(group).length) spec[group] = words(group)
  for (const c of commands) spec[c.name] = [...flagsFor(c).map(k => '--' + k), ...(c.name === 'credentials rotate' ? rotationGroups : [])]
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
      bash ? '  if ((COMP_CWORD > 1)); then key="\${COMP_WORDS[1]}"; fi' : '  if ((CURRENT > 2)); then key="$words[2]"; fi',
      `  case "$key" in ${subcommands.join('|')})`,
      bash ? '    if ((COMP_CWORD > 2)); then key="$key \${COMP_WORDS[2]}"; fi' : '    if ((CURRENT > 3)); then key="$key $words[3]"; fi',
      '  ;; esac',
      '  case "$key" in', ...Object.entries(spec).map(([k, v]) => `    '${k}') choices='${v.join(' ')}' ;;`),
      '  esac', bash ? '  COMPREPLY=( $(compgen -W "$choices" -- "\${COMP_WORDS[COMP_CWORD]}") )' : '  compadd -- \${=choices}',
      '}', bash ? 'complete -F _homelab homelab' : 'compdef _homelab homelab',
    ].join('\n')
  }
  return { data: { shell, script }, text: script }
}
