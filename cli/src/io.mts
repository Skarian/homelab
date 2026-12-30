import { execFile, spawn } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { request as https } from 'node:https'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { createUI } from './ui.mts'
import { Diagnostics, operation, providerMessage } from './diagnostics.mts'

// Only sanitized failure details may leave this boundary. Successful output,
// command lines, headers and request bodies can contain credentials.
export interface Guidance {
  resolution: string
  effect: string
  retry: string
}
export function instructions({ resolution, effect, retry }: Guidance) {
  return [resolution, effect, 'Run next  ' + retry].filter(Boolean).map(line => '  ' + line).join('\n')
}

export class Stop extends Error {
  code: string
  exit: number
  guidance?: Guidance
  constructor(message: string, code = 'failed', exit = 1, guidance?: Guidance) {
    super(message)
    this.code = code
    this.exit = exit
    this.guidance = guidance
  }
}

export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Stop(reason)
}
export function usage(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Stop(reason, 'usage', 2)
}

// A lost connection, rate limit or server error can pass by itself. A refusal
// or a missing sign-in cannot.
export const transient = (error: unknown) => error instanceof Stop && error.code === 'provider' &&
  !/\bHTTP 4(?!08|29)\d\d\b|gh auth login/.test(error.message)

// Only for requests that are safe to repeat.
export async function retried<T>(io: IO, task: () => Promise<T>, tries: number): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await task() }
    catch (error) {
      if (attempt >= tries || !transient(error)) throw error
      await delay(io.pollDelay)
    }
  }
}

// Wait for all reads before closing the log. A fast failure must not hide a
// second host's rejection or leave a late request writing after the CLI exits.
export async function allReads<T extends readonly unknown[]>(tasks: readonly [...T]) {
  const results = await Promise.allSettled(tasks)
  const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length === 1) throw errors[0]
  if (errors.length && errors.every(e => e instanceof Stop && e.code === errors[0].code && e.message === errors[0].message))
    throw errors[0]
  if (errors.length) throw new AggregateError(errors, errors.length + ' lab reads failed')
  return results.map(result => result.status === 'fulfilled' && result.value) as { [P in keyof T]: Awaited<T[P]> }
}

// Provider-specific JSON is validated at the point where it is used.
export type Data = Record<string, any>
export type Strings = Record<string, string>
export function decode(raw: string, message = 'Could not read the service response.'): any {
  try { return JSON.parse(raw) } catch (error) {
    const position = (error as Error).message.match(/at position \d+(?: \(line \d+ column \d+\))?/)?.[0]
    throw new Stop(message + ' Invalid JSON' + (position ? ' ' + position : '') + ' (' + Buffer.byteLength(raw) + ' bytes).')
  }
}
export const hex = (bytes: number) => randomBytes(bytes).toString('hex')
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const repoPattern = /^[a-zA-Z0-9-]+\/(?!\.{1,2}$)[\w.-]+$/
export const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
export const isId = (id: unknown) => Number.isSafeInteger(id) && Number(id) > 0
// Strip full ANSI escape sequences and remaining C0/C1 control characters
// from untrusted text (provider fields, filenames, host/VM names, etc.).
export const safe = (value: string) => value.replace(
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,
  '',
)

// Strip any dangerous escapes or control bytes while preserving only
// trusted SGR color/style sequences (\x1b[<digits;>m) produced by our UI.
export const safeStyled = (value: string) => value.replace(
  /\x1b\[[0-9;]*m|\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])|[\x00-\x09\x0b-\x1f\x7f-\x9f]/g,
  m => /^\x1b\[[0-9;]*m$/.test(m) ? m : '',
)

export const install: Strings = {
  op: 'Install 1Password CLI (op) with desktop integration or add it to your PATH.',
  gh: 'Install GitHub CLI (gh) or add it to your PATH.',
  cf: 'Install Cloudflare CLI with npm install -g cf or add it to your PATH.',
  tailscale: 'Install the Tailscale CLI or add it to your PATH.',
  rclone: 'Install rclone from rclone.org/downloads to connect Google Drive.',
  git: 'Install Git to use a local checkout, or run homelab connect.',
  ssh: 'Install OpenSSH and add a trusted SSH config alias for this VM.',
  'ssh-keygen': 'Install OpenSSH so setup can check your recovery SSH public key.',
  openssl: 'Install OpenSSL to validate staging HTTPS certificates.',
  lego: 'Install lego 4 or 5 for automatic staging HTTPS certificates, or import a PEM certificate pair.',
  aws: 'AWS CLI is unavailable.',
  npm: 'Install Node.js with npm and add npm to your PATH.',
}

export interface Choice<T extends string = string> {
  value: T
  label: string
  hint?: string
}
export interface AskOptions {
  hidden?: boolean
  placeholder?: string
  defaultValue?: string
  validate?: (value: string) => string | undefined
}
export interface ConfirmOptions {
  allowYes?: boolean
  active?: string
  inactive?: string
  cancelMessage?: string
}
export interface SpinnerHandle {
  update(message: string): void
  done(message?: string): void
  fail(message?: string): void
  clear(): void
}
export interface ProgressHandle {
  advance(step: number, message?: string): void
  done(message?: string): void
  fail(message?: string): void
}
export interface UIAdapter {
  intro(title: string): void
  outro(message: string): void
  note(body: string, title?: string): void
  step(message: string): void
  info(message: string): void
  success(message: string): void
  warn(message: string): void
  error(message: string): void
  text(message: string, opts?: AskOptions): Promise<string | symbol>
  password(message: string, opts?: AskOptions): Promise<string | symbol>
  confirm(message: string, opts?: { active?: string, inactive?: string }): Promise<boolean | symbol>
  select<T extends string>(message: string, options: Choice<T>[], initialValue?: T): Promise<T | symbol>
  isCancel(value: unknown): boolean
  spinner(message: string, timer?: boolean): SpinnerHandle
  progress(max: number, message: string): ProgressHandle
}

const noopSpinner: SpinnerHandle = { update() {}, done() {}, fail() {}, clear() {} }
const noopProgress: ProgressHandle = { advance() {}, done() {}, fail() {} }

export function executable(tool: string, inaccessible?: () => void): string[] | undefined {
  const win = process.platform === 'win32'
  let denied = false
  const dirs = (process.env.PATH ?? '').split(delimiter).map(d => d.replace(/^"|"$/g, '')).filter(isAbsolute)
  for (const alias of tool === 'cf' ? ['cloudflare', 'cf'] : [tool]) {
    for (const dir of dirs) {
      // Avoid cmd.exe for npm shims. In particular, never let it parse JSON.
      if (win && ['cf', 'npm'].includes(tool)) {
        const entry = join(dir, 'node_modules', tool, 'bin', tool === 'cf' ? 'cf' : 'npm-cli.js')
        if (existsSync(entry)) return [process.execPath, entry]
      }
      const path = join(dir, alias + (win ? '.exe' : ''))
      try {
        accessSync(path, constants.X_OK)
        if (lstatSync(realpathSync(path)).isFile()) return [path]
      } catch (err) {
        // A sandbox can see a WinGet link but deny access to its target.
        // An unreadable PATH directory alone is no evidence of an installation.
        const code = (err as NodeJS.ErrnoException).code
        if (code === 'EPERM' || code === 'EACCES') {
          try {
            const entry = lstatSync(path)
            if (entry.isSymbolicLink() || entry.isFile()) denied = true
          } catch { /* keep looking for a usable executable */ }
        }
      }
    }
  }
  if (win && tool === 'openssl') {
    const git = executable('git')
    if (git) {
      const path = resolve(dirname(git[0]), '../usr/bin/openssl.exe')
      if (existsSync(path)) return [path]
    }
  }
  if (denied) inaccessible?.()
}

export function childEnv(tool: string, extra?: Strings): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  // Service-account checks must never fall back to the owner's desktop.
  if (tool === 'op' && extra?.OP_SERVICE_ACCOUNT_TOKEN) extra = { ...extra, OP_BIOMETRIC_UNLOCK_ENABLED: 'false' }
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(OP_SERVICE_ACCOUNT|OP_CONNECT_|OP_DEBUG|GH_TOKEN|GITHUB_TOKEN|CLOUDFLARE_|CF_|RCLONE_|GH_REPO|GH_HOST|GH_DEBUG|NODE_OPTIONS|LEGO_|HOMELAB_|OPERATIONS_TOKEN|DEPLOY_TOKEN|PVE_|PDM_|AWS_)/i.test(key)) continue
    if (/^OP_SESSION/i.test(key) && (tool !== 'op' || extra)) continue
    if (/^OP_BIOMETRIC_UNLOCK_ENABLED$/i.test(key) && extra?.OP_BIOMETRIC_UNLOCK_ENABLED !== undefined) continue
    env[key] = value
  }
  return { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_HOST: 'github.com',
    CLOUDFLARE_TELEMETRY_DISABLED: '1', WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1', ...extra }
}

export interface RunOptions {
  activity?: string
  data?: unknown
  env?: Strings
  cwd?: string
  timeout?: number
  reason?: string
  failure?: (stderr: string, code?: string) => Stop | undefined
  isolated?: boolean
}
export interface HttpOptions {
  activity?: string
  // Keep private policy text and its concurrency token together. A JSON
  // round-trip would lose comments and could expose policy fragments on error.
  policy?: boolean
  method?: 'POST' | 'PUT' | 'GET' | 'DELETE' | 'PATCH'
  bearer?: string
  headers?: Strings
  data?: unknown
  accept?: number[]
  // Statuses that mean the feature is off. Return null, like a missing page.
  absent?: number[]
  reason: string
  address?: string
  ca?: string
  port?: number
}

function body(data: unknown) {
  return typeof data === 'string' ? data : data === undefined ? '' : JSON.stringify(data)
}

export function localFile(path: string, max = 131072): string {
  const file = resolve(path.replace(/^~[\\/]/, homedir() + sep))
  const stat = lstatSync(file)
  check(stat.isFile() && stat.size < max, 'Choose a small regular file without symlinks.')
  return realpathSync(file)
}

// A command can start in the user's home directory. Check the actual
// location of a key or download, including nested repos and linked worktrees.
function gitRoot(dir: string) {
  for (;;) {
    try {
      if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) return dir
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
    const parent = dirname(dir)
    if (parent === dir) return
    dir = parent
  }
}

export function outsideCheckout(path: string) {
  check(!gitRoot(dirname(path)), 'Keep private files outside your Git repository first.')
}

export function readDomain(root: string) {
  const path = join(root, 'config/domain')
  check(localFile(path, 1024) === path, 'Restore config/domain from Git so it is a regular file.')
  return readFileSync(path, 'utf8')
}

export class IO {
  // Time GitHub gets to list a dispatched run before we send it again.
  listingDelay = 120_000
  // Pause between checks of a remote job or service.
  pollDelay = 10_000
  // Keeps a suggested command on the lab chosen for this one.
  repoFlag = ''
  diagnostics = new Diagnostics()
  private activeSpinner?: SpinnerHandle
  private pending = new Map<symbol, string>()
  private transient?: SpinnerHandle
  cwd = process.cwd()
  home = homedir()
  json = false
  nonInteractive = false
  yes = false
  cancelHint?: string

  log(message: string) {
    if (!this.json) process.stderr.write(safeStyled(message) + '\n')
  }

  private get tty() {
    return this.interactive && !!process.stderr.isTTY
  }

  private ui(): UIAdapter {
    return createUI()
  }

  intro(title: string) {
    if (this.json) return
    if (this.tty) this.ui().intro(safe(title))
    else this.log(safe(title))
  }

  outro(message: string) {
    if (this.json) return
    if (this.tty) this.ui().outro(safe(message))
    else this.log(safe(message))
  }

  note(body: string, title?: string) {
    if (this.json) return
    if (this.tty) this.ui().note(safeStyled(body), title ? safe(title) : undefined)
    else this.log((title ? safe(title) + '\n' : '') + safeStyled(body))
  }

  step(message: string) {
    if (this.json) return
    if (this.tty) this.ui().step(safeStyled(message))
    else this.log(safeStyled(message))
  }

  success(message: string) {
    this.diagnostics.event('complete', { message })
    if (this.json) return
    if (this.tty) this.ui().success(safeStyled(message))
    else this.log(safeStyled(message))
  }

  warn(message: string) {
    if (this.json) return
    if (this.tty) this.ui().warn(safeStyled(message))
    else this.log(safeStyled(message))
  }

  spin(message: string, timer = true): SpinnerHandle {
    this.diagnostics.event('stage', { message })
    if (!this.tty) return noopSpinner
    this.activeSpinner?.clear()
    const spinner = this.ui().spinner(safe(message), timer)
    const finish = (how: 'done' | 'fail' | 'clear', label?: string) => {
      if (this.activeSpinner !== handle) return
      this.activeSpinner = undefined
      spinner[how](label && safe(label))
    }
    const handle: SpinnerHandle = {
      update: next => { if (this.activeSpinner === handle) spinner.update(safe(next)) },
      done: label => finish('done', label), fail: label => finish('fail', label), clear: () => finish('clear'),
    }
    return this.activeSpinner = handle
  }

  // Cover short, ungrouped calls without flashing a spinner for every
  // subprocess. Concurrent requests share one line until the last finishes.
  async working<T>(message: string, task: () => Promise<T>): Promise<T> {
    this.diagnostics.event('operation', { message })
    if (!this.tty || (this.activeSpinner && !this.transient)) return task()
    const id = Symbol()
    const timer = setTimeout(() => {
      this.pending.set(id, message)
      if (!this.activeSpinner) this.transient = this.spin(message)
    }, 180)
    try { return await task() }
    finally {
      clearTimeout(timer)
      if (this.pending.delete(id) && this.transient) {
        const next = this.pending.values().next().value
        if (next) this.transient.update(next)
        else { this.transient.clear(); this.transient = undefined }
      }
    }
  }

  async stage<T>(message: string, task: () => Promise<T>): Promise<T> {
    const spin = this.spin(message)
    try { return await task() }
    finally { spin.clear() }
  }

  progress(max: number, message: string): ProgressHandle {
    if (!this.tty) return noopProgress
    return this.ui().progress(max, safe(message))
  }

  // Passphrases stay between OpenSSH and the owner's terminal. Capture only
  // the public half when deriving a key for a local comparison.
  async openSSH(args: string[]) {
    check(['-y', '-p', '-t'].includes(args[0]), 'Unsupported recovery key operation.')
    return this.terminal('ssh-keygen', args)
  }

  async terminal(tool: 'ssh-keygen' | 'cf' | 'gh', args: string[]) {
    if (!this.interactive) throw new Stop('Use a private terminal for ' + tool + '.', 'input_required', 3)
    const cmd = executable(tool)
    check(cmd, install[tool])
    this.activeSpinner?.clear()
    const env = childEnv(tool)
    delete env.SSH_ASKPASS
    delete env.SSH_ASKPASS_REQUIRE
    if (tool === 'gh') delete env.GH_PROMPT_DISABLED
    const derive = tool === 'ssh-keygen' && args[0] === '-y'
    const name = operation(tool, args)
    this.diagnostics.event('process', { name })
    return new Promise<string>((resolve, reject) => {
      let output = ''
      const child = spawn(cmd[0], [...cmd.slice(1), ...args], {
        cwd: this.cwd, env, stdio: ['inherit', derive ? 'pipe' : 'inherit', 'inherit'],
      })
      child.stdout?.on('data', chunk => { output += chunk })
      child.once('error', error => reject(new Stop(this.diagnostics.failure(name, this.diagnostics.describe(error)))))
      child.once('close', (code, signal) => {
        if (code !== 0) return reject(new Stop(this.diagnostics.failure(name,
          name + ' stopped (' + (signal || 'exit ' + code) + '). Check the message above and retry.')))
        this.diagnostics.event('exit', { name, exit: 0 })
        resolve(output.trim())
      })
    })
  }

  async unlocksWithoutPassphrase(path: string) {
    try {
      await this.runChild('ssh-keygen', ['-y', '-P', '', '-f', path], { timeout: 10 })
      return true
    } catch (error) {
      const err = error as { stderr?: string }
      if (/incorrect passphrase|bad passphrase/i.test(err.stderr ?? '')) return false
      throw new Stop(this.diagnostics.failure('Check recovery key protection', err.stderr ?? this.diagnostics.describe(error)))
    }
  }

  async run(tool: string, args: string[], options: RunOptions = {}): Promise<string> {
    const name = operation(tool, args)
    const service: Strings = { gh: 'GitHub', cf: 'Cloudflare', op: '1Password', tailscale: 'Tailscale', rclone: 'Google Drive' }
    const action = options.activity ?? (service[tool] ? 'Waiting for ' + service[tool] + '...' : 'Running ' + name + '...')
    const trace = this.diagnostics
    trace.protectEnvironment(options.env)
    trace.protectFields(options.data)
    if (typeof options.data === 'string') trace.protect(options.data)
    trace.event('process', { name, action })
    const started = Date.now()
    return this.working(action, async () => {
      try {
        const output = await this.runChild(tool, args, options)
        trace.event('exit', { name, exit: 0, ms: Date.now() - started })
        return output
      } catch (error) {
        const err = error as NodeJS.ErrnoException & { stdout?: string, stderr?: string, signal?: string, killed?: boolean, inputError?: Error }
        const code = err.killed && err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'ETIMEDOUT' : err.code
        const info = [err.signal, code !== undefined && (typeof code === 'number' ? 'exit ' + code : code)].filter(Boolean).join(', ')
        // gh api can put a field-by-field rejection on stdout and only the status on stderr.
        const api = (tool === 'gh' && args[0] === 'api') || tool === 'cf'
        const structured = api && err.stdout ? providerMessage(err.stdout, trace, true) : ''
        const message = [err.stderr?.trim(), structured,
          err.inputError && 'Could not finish sending input. ' + trace.describe(err.inputError),
          code === 'ETIMEDOUT' && 'Timed out after ' + (options.timeout ?? 90) + ' seconds.',
          code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && 'Process output exceeded 16 MiB.']
          .filter(Boolean).join('\n') || trace.describe(error)
        const detail = trace.failure(name, [info, message].filter(Boolean).join('\n'), {
          code, signal: err.signal, ms: Date.now() - started,
        })
        const failure = error instanceof Stop ? error : options.failure?.(err.stderr ?? '', typeof code === 'string' ? code : undefined)
          ?? new Stop(options.reason ?? install[tool] ?? 'The command failed.', 'provider')
        if (!(error instanceof Stop)) failure.message += '\n' + name + '  ' + detail
        throw failure
      }
    })
  }

  private runChild(tool: string, args: string[], options: RunOptions): Promise<string> {
    const cmd = executable(tool)
    check(cmd, install[tool])
    // On Unix Node supplies a socket for stdin. Give op a real pipe for
    // JSON input so it recognizes '-' as stdin, including on item writes.
    // -p ignores shell hooks. exec keeps timeouts directed at op itself.
    // Only the fixed script is interpreted. No JSON in argv or on disk.
    const pipe = tool === 'op' && options.data !== undefined && process.platform !== 'win32'
    const [program, ...argv] = pipe
      ? ['/bin/bash', '-p', '-c', 'exec "$@" < <(/bin/cat)', 'homelab-op', ...cmd, ...args]
      : [...cmd, ...args]
    const input = body(options.data)
    return new Promise<string>((resolve, reject) => {
      let inputError: Error | undefined
      const child = execFile(program, argv, {
        cwd: options.cwd ?? this.cwd, timeout: (options.timeout ?? 90) * 1000,
        windowsHide: true, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8',
        env: options.isolated ? options.env : childEnv(tool, options.env),
      }, (error, stdout, stderr) => {
        if (!error && !inputError) return resolve(stdout.trim())
        reject(Object.assign(error ?? new Error('The process closed stdin before it received all input.'), { stdout, stderr, inputError }))
      })
      // A child can reject a request before draining stdin. Still wait for
      // its exit so the owner sees the provider's controlled diagnostic.
      child.stdin?.on('error', error => { if (input) inputError = error })
      child.stdin?.end(input)
    })
  }

  // HTTPS only, no redirects. For Proxmox, connect to the verified tailnet
  // address while checking the node's enrolled CA and DNS identity.
  async request(host: string, path: string, opts: HttpOptions): Promise<any> {
    const provider = host === 'api.tailscale.com' ? 'Tailscale' : host.endsWith('.googleapis.com') ? 'Google Drive'
      : host === 'api.github.com' ? 'GitHub' : host === 'api.cloudflare.com' ? 'Cloudflare'
      : host.startsWith('enroll.') ? 'enrollment' : host.endsWith('letsencrypt.org') ? 'Let’s Encrypt' : 'Proxmox'
    const action = opts.activity ?? 'Waiting for ' + provider + '...'
    const trace = this.diagnostics
    trace.protect(opts.bearer)
    trace.protectFields(opts.headers)
    trace.protectFields(opts.data)
    if (!opts.policy && typeof opts.data === 'string')
      for (const value of new URLSearchParams(opts.data).values()) trace.protect(value)
    const method = opts.method ?? 'GET'
    const route = path.split('?')[0].replace(/\/(keys|device|files|accounts|zones|nodes|repos)\/[^/]+/g, '/$1/<id>')
    const name = provider + ' ' + method + ' ' + route
    const started = Date.now()
    trace.event('request', { name, action })
    return this.working(action, async () => {
      try { return await this.send(host, path, opts, name, started) }
      catch (error) {
        if (error instanceof Stop) throw error
        const detail = trace.failure(name, trace.describe(error), { ms: Date.now() - started })
        throw new Stop(opts.reason + '\n' + name + '\n' + detail, 'provider')
      }
    })
  }

  private async send(host: string, path: string, opts: HttpOptions, name: string, started: number): Promise<any> {
    const { data, reason, bearer, ca, address } = opts
    const headers = { 'User-Agent': 'homelab', ...opts.headers,
      // Only the lab's own Worker gets this ID, never another provider.
      ...(host.startsWith('enroll.') && { 'X-Homelab-Command': this.diagnostics.id }),
      ...(bearer && { Authorization: 'Bearer ' + bearer }),
      ...(data !== undefined && typeof data !== 'string' && { 'Content-Type': 'application/json' }) }
    return new Promise((resolve, reject) => {
      const req = https({ hostname: address ?? host, servername: host, ca, agent: false,
        rejectUnauthorized: true, port: opts.port ?? 443, method: opts.method ?? 'GET', path,
        headers: { ...headers, Host: host + (opts.port ? ':' + opts.port : '') },
        signal: AbortSignal.timeout(30_000) }, response => {
        const status = response.statusCode ?? 0
        const absent = status === 404 || !!opts.absent?.includes(status)
        const accepted = (opts.accept ?? [200]).includes(status) || !!opts.absent?.includes(status)
        const header = (key: string) => String(response.headers[key] ?? '')
        const requestId = header('x-request-id') || header('x-tailscale-request-id') || header('x-github-request-id') || header('cf-ray')
        const reference = header('x-homelab-error')
        const retryAfter = header('retry-after')
        const context = [requestId && 'Request ID  ' + requestId, reference && 'Lab error  ' + reference,
          retryAfter && 'Retry-After  ' + retryAfter].filter(Boolean).join('\n')
        const chunks: Buffer[] = []
        let size = 0
        response.on('data', chunk => {
          size += chunk.length
          if (size > 16 * 1024 * 1024) response.destroy(new Error('HTTP ' + status + ' response exceeded 16 MiB.'))
          else chunks.push(chunk)
        })
        response.on('error', error => reject(new Error('HTTP ' + status + ' response interrupted after ' +
          size + ' bytes.' + (context ? '\n' + context : ''), { cause: error })))
        response.on('end', () => {
          const fields = { status, requestId, reference, retryAfter, bytes: size, ms: Date.now() - started }
          const raw = Buffer.concat(chunks).toString('utf8')
          const trace = this.diagnostics
          trace.event('response', { name, ...fields })
          if (opts.policy) {
            // Tailscale can return failed policy tests with HTTP 200. Leave
            // interpretation to the caller, including the request reference.
            return resolve({ text: raw, etag: header('etag'), status, context, requestId })
          }
          if (!accepted || (status >= 400 && !absent)) {
            const message = providerMessage(raw, trace) || response.statusMessage || 'Empty error response'
            const detail = trace.failure(name, [message, context].filter(Boolean).join('\n'), fields)
            if (!accepted) return reject(new Stop(`${reason} (HTTP ${status})\n${name}\n${detail}`, 'provider'))
          }
          if (absent) return resolve(null)
          try {
            const value = size ? JSON.parse(raw) : {}
            trace.protectFields(value)
            resolve(value)
          } catch (error) {
            const detail = trace.failure(name, [trace.describe(error), context].filter(Boolean).join('\n'), fields)
            reject(new Stop(reason + '\n' + name + ' returned invalid JSON (HTTP ' + status + ')\n' + detail, 'provider'))
          }
        })
      })
      req.on('error', reject)
      req.end(body(data))
    })
  }

  async checkout() {
    // Native resolution expands Windows short paths and drive-letter aliases
    // without folding distinct case-sensitive directory names together.
    const root = gitRoot(realpathSync.native(this.cwd))
    if (!root || !existsSync(join(root, 'config/domain'))) return
    const reported = realpathSync.native(await this.run('git', ['rev-parse', '--show-toplevel']))
    check(reported === root, 'Git reported a different project folder. Run homelab connect.')
    this.cwd = root
    const origin = await this.run('git', ['remote', 'get-url', 'origin'])
    const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)?.[1]
    check(repo && repoPattern.test(repo), 'Expected a github.com origin for this checkout. Run homelab connect to choose a lab.')
    return repo
  }

  get interactive() {
    return !this.json && !this.nonInteractive && !!process.stdin.isTTY && !!process.stderr.isTTY
  }

  async ask(message: string, hiddenOrOpts: boolean | AskOptions = false): Promise<string> {
    const opts: AskOptions = typeof hiddenOrOpts === 'boolean' ? { hidden: hiddenOrOpts } : hiddenOrOpts
    if (!this.interactive) throw new Stop('Run this in a private interactive terminal. ' + safe(message), 'input_required', 3)
    this.activeSpinner?.clear()
    // Record which question is waiting, never the answer.
    this.diagnostics.event('prompt', { message })
    const ui = this.ui()
    const answer = opts.hidden ? await ui.password(safe(message), opts) : await ui.text(safe(message), opts)
    if (ui.isCancel(answer)) throw new Stop(this.cancelHint ?? 'Cancelled. No changes were made.', 'cancelled', 130)
    const value = String(answer ?? '').trim()
    if (opts.hidden) this.diagnostics.protect(value)
    return value
  }

  async confirm(message: string, allowYesOrOpts: boolean | ConfirmOptions = false) {
    const opts: ConfirmOptions = typeof allowYesOrOpts === 'boolean' ? { allowYes: allowYesOrOpts } : allowYesOrOpts
    if (opts.allowYes && this.yes) return
    if (!this.interactive) throw new Stop('Run this in a private interactive terminal. ' + safe(message), 'input_required', 3)
    this.activeSpinner?.clear()
    this.diagnostics.event('prompt', { message })
    const ui = this.ui()
    const ok = await ui.confirm(safe(message), { active: opts.active ? safe(opts.active) : undefined, inactive: opts.inactive ? safe(opts.inactive) : undefined })
    if (ui.isCancel(ok) || ok !== true)
      throw new Stop(opts.cancelMessage ?? this.cancelHint ?? 'Cancelled. No changes were made.', 'cancelled', 130)
  }

  async choose<T extends string>(message: string, choices: Choice<T>[], initialValue?: T): Promise<T> {
    if (!this.interactive) throw new Stop('Run this in a private interactive terminal. ' + safe(message), 'input_required', 3)
    this.activeSpinner?.clear()
    this.diagnostics.event('prompt', { message })
    const ui = this.ui()
    const clean = choices.map(c => ({ value: c.value, label: safe(c.label), ...(c.hint ? { hint: safe(c.hint) } : {}) }))
    const selected = await ui.select<T>(safe(message), clean, initialValue)
    if (ui.isCancel(selected)) throw new Stop(this.cancelHint ?? 'Cancelled. No changes were made.', 'cancelled', 130)
    return selected as T
  }

  guide(url: string, message: string, title?: string) {
    this.activeSpinner?.clear()
    const body = safeStyled(message) + '\n\n' + safe(url)
    if (this.tty) this.ui().note(body, title ? safe(title) : undefined)
    else this.log(safeStyled(message) + '\n  ' + safe(url))
    if (!this.interactive) return
    const [cmd, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
      : [process.platform === 'darwin' ? 'open' : 'xdg-open']
    const child = spawn(cmd, [...args, url], { stdio: 'ignore', detached: true, windowsHide: true, env: childEnv(cmd) })
    child.on('error', error => {
      this.warn(this.diagnostics.failure('Open browser', this.diagnostics.describe(error)))
    }) // The URL is also displayed for a manual visit.
    child.on('exit', (code, signal) => {
      if (code !== 0) this.warn(this.diagnostics.failure('Open browser', cmd + ' ' + (signal ?? 'exit ' + code)))
    })
    child.unref()
  }

  async file(message: string, pattern?: RegExp, privateFile = false) {
    const value = (await this.ask(message, { placeholder: 'Path to file' })).replace(/^["']|["']$/g, '')
    if (!value) throw new Stop(this.cancelHint ?? 'Cancelled. Run the same command when the file is ready.', 'cancelled', 130)
    let path: string
    try { path = localFile(value) }
    catch (error) {
      if (error instanceof Stop) throw error
      this.diagnostics.capture('Open the selected file', error)
      throw new Stop('Could not open that file. Check its path and permissions, then run the same command to resume.')
    }
    if (privateFile) outsideCheckout(path)
    check(!pattern || pattern.test(path), 'That file has the wrong extension. Choose the matching file.')
    return path
  }

  // A manual file picker is always reachable, even when a browser uses a
  // different Downloads directory. Never leave a pending stdin listener.
  async waitForDownload(message: string, ready: () => boolean) {
    if (!this.tty) return
    const spin = this.spin(message)
    const input = process.stdin
    const paused = input.readableFlowing !== true
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = () => {
          clearInterval(interval)
          input.off('data', finish)
          input.off('end', finish)
          if (paused) input.pause()
          resolve()
        }
        const interval = setInterval(() => {
          try { if (ready()) finish() }
          catch (error) { reject(error); finish() }
        }, 500)
        input.once('data', finish)
        input.once('end', finish)
        input.resume()
      })
    } finally { spin.clear() }
  }
}
