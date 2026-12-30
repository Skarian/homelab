import { randomBytes } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'

const sensitive = /^(?:(?:.*[-_])?(?:password|passwd|secret|token|otp|authorization|credential|cookie|private[-_]?key|api[-_]?key|authkey|bearer|refresh|accessToken|refreshToken|clientSecret|rclone[-_]config|key-base64|value|access_key_id|secret_access_key)|cipassword|OP_SESSION.*|HOMELAB_PVE_READERS|HOMELAB_PDM_READER)$/i
const controls = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g
const marker = '[redacted]'
const filePattern = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-([\da-f]{12})\.jsonl$/
export const commandId = /^[\da-f]{12}$/

export function logDirectory() {
  const { HOMELAB_LOG_DIR, LOCALAPPDATA, XDG_STATE_HOME } = process.env
  if (HOMELAB_LOG_DIR && isAbsolute(HOMELAB_LOG_DIR)) return HOMELAB_LOG_DIR
  if (process.platform === 'win32') return join(LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'homelab', 'logs')
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Logs', 'homelab')
  return join(XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'homelab', 'logs')
}

function logFiles(dir: string) {
  try { return readdirSync(dir).filter(f => filePattern.test(f)).sort() }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return []
  }
}

// Keep the newest 200 logs, and every log from the last 90 days.
function prune(dir: string) {
  const cutoff = new Date(Date.now() - 90 * 86400_000).toISOString().slice(0, 10)
  for (const name of logFiles(dir).slice(0, -200)) {
    if (name.slice(0, 10) >= cutoff) break
    try { unlinkSync(join(dir, name)) } catch { /* another command removed it, or it is in use */ }
  }
}

// Prefer the newest command that failed or never finished. A failed attempt
// to read other logs must not hide the failure being investigated.
export function latestLog(dir = logDirectory(), id?: string) {
  const names = logFiles(dir).filter(name => !id || filePattern.exec(name)![1] === id).reverse()
  let first
  for (const name of names) {
    let log
    try { log = readLog(join(dir, name)) }
    catch (error) {
      if (id || names.length === 1) throw error
      continue
    }
    first ??= log
    if (log.events[0]?.command !== 'logs' &&
      (log.unfinished || log.issues || log.events.some(e => e.event === 'failure'))) return log
  }
  return first
}

function readLog(path: string) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error('Open the diagnostic file directly to inspect it.')
  const events = [], issues: string[] = []
  // A process can die during a write. Still replay the complete entries
  // without including arbitrary fragments from the interrupted record.
  for (const [i, line] of readFileSync(path, 'utf8').trimEnd().split('\n').entries()) {
    try {
      const entry = JSON.parse(line)
      if (typeof entry?.event === 'string' && typeof entry.at === 'string') {
        events.push(entry)
        continue
      }
    } catch (error) { if (!(error instanceof SyntaxError)) throw error }
    issues.push('Incomplete or invalid diagnostic record on line ' + (i + 1) + '.')
  }
  const unfinished = !events.some(e => e.event === 'finish' || e.event === 'failure')
  return { path, events, ...(unfinished && { unfinished }), ...(issues.length && { issues }) }
}

// Keep the provider's wording, including nested field and validation errors.
// Never serialize a response, headers, process arguments, stdout, or input.
export function providerMessage(raw: string, trace?: Diagnostics, structuredOnly = false) {
  let body
  try { body = JSON.parse(raw) }
  catch { return structuredOnly ? '' : raw.trim() }
  if (typeof body === 'string') return structuredOnly ? '' : body
  // Some providers echo submitted secrets inside the human-readable message.
  trace?.protectFields(body)
  const lines: string[] = []
  const collect = (value: unknown, key = '', depth = 0) => {
    if (depth > 30) return
    if (typeof value === 'string' || typeof value === 'number') {
      if (value !== '') lines.push((key ? key + '  ' : '') + value)
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, key, depth + 1)
    } else if (value && typeof value === 'object') {
      for (const [name, field] of Object.entries(value)) {
        if (/^(error(s|_description|Message)?|message|msg|description|reason|cause|code|status|details?|title|field|location|hint|validationErrors|violations|fieldViolations|messages|error_chain|help|summary|problem|type|resource|documentation_url|pointer|source)$/i.test(name) ||
            (/^(errors|validationErrors)$/i.test(key) && /^[\w.-]{1,60}$/.test(name) && !sensitive.test(name) && name !== 'key'))
          collect(field, name === 'message' ? '' : name, depth + 1)
      }
    }
  }
  collect(body)
  return lines.join('\n')
}

export function operation(tool: string, args: string[]) {
  if (args.includes('--help')) return tool + ' help'
  if (args.includes('--version')) return tool + ' version'
  // Select fixed verbs only. Other arguments can contain vault and file paths.
  const verbs = 'item vault service-account user list create read get edit set secret auth whoami status api config verify buckets r2 accounts tokens permission-groups zones dns records workers scripts search delete install pack rev-parse remote get-url'.split(' ')
  const parts = [tool]
  if (tool === 'gh' && args[0] === 'run' && args[1] === 'view') return 'gh run view --log-failed'
  for (const word of args.slice(0, 4)) {
    if (!verbs.includes(word)) break
    parts.push(word)
  }
  if (tool === 'gh' && args[0] === 'api') {
    const method = args[args.indexOf('--method') + 1]
    if (/^(GET|POST|PATCH|PUT|DELETE)$/.test(method)) parts.push(method)
    const route = args[args.indexOf('--method') + 2]?.split('?')[0] ?? ''
    const resources = 'repos actions environments variables secrets workflows runs jobs dispatches cancel deployment-branch-policies user contents'.split(' ')
    parts.push(route.split('/').filter(name => resources.includes(name)).join('/'))
  }
  return parts.join(' ')
}

type Entry = { at: string, event: string, [key: string]: unknown }

// Each command owns its trace. Write every event at once, so a hang, a closed
// terminal or a crash leaves its last step on disk. Never mask a failure with
// a logging error.
export class Diagnostics {
  // Also sent to the enrollment Worker and GitHub to match their records.
  readonly id = randomBytes(6).toString('hex')
  private dir?: string
  private fd?: number
  private secrets = new Set<string>()
  readonly failures: string[] = []
  publicStatus = ''
  path?: string
  problem?: string

  start(command: string, version: string, dir = logDirectory()) {
    this.dir = dir
    try { prune(dir) } catch { /* an unreadable folder is reported by the first write */ }
    this.protectEnvironment(process.env)
    this.protectProfile(homedir())
    this.event('start', { command, id: this.id, version, node: process.version, platform: process.platform, arch: process.arch, pid: process.pid })
  }

  protect(value: unknown) {
    if (typeof value !== 'string' || value.length < 4 || /^(?:true|false)$/i.test(value)) return
    if (this.secrets.has(value)) return
    this.secrets.add(value)
    if (value.length < 4096 && /[^a-zA-Z0-9_]/.test(value)) {
      const encoded = encodeURIComponent(value.replace(/[\uD800-\uDFFF]/gu, '�'))
      this.secrets.add(encoded)
      this.secrets.add(encoded.replaceAll('%20', '+'))
      this.secrets.add(JSON.stringify(value).slice(1, -1))
    }
    for (const part of value.split(/\r?\n/)) if (part.length >= 8) this.secrets.add(part)
  }

  private protectProfile(path: string) {
    const folder = path.replace(/[\\/]+$/, '')
    const normalized = folder.replaceAll('\\', '/')
    this.protect(folder)
    this.protect(normalized)
    this.protect(encodeURI(normalized.replace(/[\uD800-\uDFFF]/gu, '�')))
  }

  protectEnvironment(env?: NodeJS.ProcessEnv) {
    this.protectFields(env)
    // op includes its profile folder in startup errors. Child processes
    // can use a different account or config directory from this terminal.
    for (const [key, value] of Object.entries(env ?? {})) {
      if (value && /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|XDG_CONFIG_HOME|OP_CONFIG_DIR|GH_CONFIG_DIR)$/i.test(key))
        this.protectProfile(value)
    }
  }

  protectFields(input: unknown, depth = 0) {
    if (!input || typeof input !== 'object' || depth > 16) return
    // Proxmox settings and GitHub variables name the setting beside its value.
    // Only that name can tell whether the value is private.
    const row = input as Record<string, unknown>
    const label = typeof row.key === 'string' && /^[a-z][\w.-]{0,63}$/i.test(row.key) &&
      ['value', 'pending', 'delete'].some(name => name in row) ? row.key :
      typeof row.name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(row.name) && 'value' in row ? row.name : undefined
    if (label !== undefined && !sensitive.test(label)) return
    if (label !== undefined) for (const name of ['value', 'pending']) this.protect(row[name])
    for (const [name, field] of Object.entries(input)) {
      if (sensitive.test(name) || (name === 'key' && label === undefined)) this.protect(field)
      if (typeof field === 'object') this.protectFields(field, depth + 1)
    }
  }

  clean(text: string) {
    let result = text
    const secrets = [...this.secrets].sort((a, b) => b.length - a.length)
    for (const secret of secrets) result = result.replaceAll(secret, marker)
    result = stripVTControlCharacters(result.replaceAll('\r\n', '\n').replaceAll('\t', '  ')).replace(controls, '')
    for (const secret of secrets) result = result.replaceAll(secret, marker)
    return result
      .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, marker)
      .replace(/\b(?:tskey-\w+-|github_pat_|gh[pousr]_|ops_|ya29\.|GOCSPX-|eyJ[A-Za-z0-9_-]*\.)[^\s"',;]+/gi, marker)
      .replace(/(?:otpauth|op):\/\/[^\s"'<>]+/gi, marker)
      .replace(/\$6\$[\w./]+\$[\w./]+/g, marker)
      .replace(/(https?:\/\/)[^/\s"'<>]+:[^/\s"'<>]+@/gi, '$1' + marker + '@')
      .replace(/(https?:\/\/[^\s?"'<>]+)\?[^\s"'<>]+/gi, '$1?' + marker)
      .replace(/(\b(?:bearer|basic|PVEAPIToken|PDMAPIToken)\b[ =]+)[^\s"',;]+/gi, '$1' + marker)
      .replace(/(["']?\b(?:[\w-]*[_-])?(?:token|secret|password|passwd|otp|key|cookie|authorization|authkey|credential|refresh|apiKey|clientSecret|value)["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\n,}]+)/gi, '$1' + marker)
  }

  describe(error: unknown, stack = false): string {
    const parts: string[] = []
    const seen = new Set<unknown>()
    const visit = (cause: unknown) => {
      if (!cause || seen.has(cause)) return
      seen.add(cause)
      if (!(cause instanceof Error)) { parts.push(String(cause)); return }
      const err = cause as NodeJS.ErrnoException
      const code = err.code ? ' (' + err.code + ')' : ''
      // execFile embeds argv in Error.message, and JSON.parse can include
      // fragments of the input. Neither is a safe source of diagnostics.
      const message = 'cmd' in err ? 'Child process failed' : err instanceof SyntaxError
        ? 'Invalid syntax ' + (err.message.match(/at position \d+.*$/)?.[0] ?? '') : err.message
      parts.push(err.name + code + '  ' + message)
      if (stack) parts.push(...(err.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)))
      if (err instanceof AggregateError) for (const item of err.errors) visit(item)
      visit(err.cause)
    }
    visit(error)
    return this.clean(parts.join('\n'))
  }

  event(event: string, fields: Record<string, string | number | boolean | undefined> = {}) {
    if (!this.dir || this.problem) return
    const entry: Entry = { at: new Date().toISOString(), event }
    for (const [key, value] of Object.entries(fields)) entry[key] = typeof value === 'string' ? this.clean(value) : value
    try {
      if (this.fd === undefined) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 })
        const location = join(this.dir, entry.at.replace(/[:.]/g, '-') + '-' + this.id + '.jsonl')
        this.fd = openSync(location, 'wx', 0o600)
        if (!fstatSync(this.fd).isFile()) throw new Error('Not a regular file')
        this.path = location
      }
      writeFileSync(this.fd, JSON.stringify(entry) + '\n')
    } catch (error) {
      this.problem = 'Could not write the diagnostic log. ' + this.describe(error)
    }
  }

  failure(action: string, message: string, fields: Record<string, string | number | undefined> = {}) {
    if (typeof fields.status === 'number') this.publicStatus = ' HTTP ' + fields.status + '.'
    else if (typeof fields.code === 'number') this.publicStatus = ' Exit ' + fields.code + '.'
    else if (fields.code === 'ETIMEDOUT') this.publicStatus = ' Timed out.'
    const detail = this.clean(message)
    this.failures.push(this.clean(action) + '\n' + detail)
    this.event('failure', { action, message: detail, ...fields })
    return detail
  }

  capture(action: string, error: unknown) {
    const reason = this.describe(error)
    this.event('caught', { action, message: this.describe(error, true) })
    if (!this.failures.some(prior => reason.includes(prior.slice(prior.indexOf('\n') + 1))))
      this.failure(action, reason)
    return reason
  }

  // Usage errors, missing input and cancellations are normal endings.
  stopped(message: string, fields: Record<string, string | number | undefined> = {}) {
    this.event('stopped', { message, ...fields })
  }

  finish(exit: number) {
    this.event('finish', { exit, failures: this.failures.length })
    this.close()
  }

  get open() { return this.dir !== undefined }

  close() {
    this.dir = undefined
    if (this.fd !== undefined) {
      try { closeSync(this.fd) } catch (error) { this.problem = 'Could not close the diagnostic log. ' + this.describe(error) }
      this.fd = undefined
    }
    this.secrets.clear()
  }
}
