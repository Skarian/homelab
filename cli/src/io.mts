import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { request as https } from 'node:https'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'

// Only controlled diagnostics may be shown. A tool error, command line or
// provider body can include the very secret we were trying to save.
export interface Guidance {
  resolution: string
  effect: string
  retry: string
}
export function instructions({ resolution, effect, retry }: Guidance) {
  return [`  Resolution  ${resolution}`, `  Effect      ${effect}`, `  Retry       ${retry}`].join('\n')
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

// Provider-specific JSON is validated at the point where it is used.
export type Data = Record<string, any>
export type Strings = Record<string, string>
export function decode(raw: string, message = 'Unexpected provider response.'): any {
  try { return JSON.parse(raw) } catch { throw new Stop(message) }
}
export const hex = (bytes: number) => randomBytes(bytes).toString('hex')
export const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const repoPattern = /^[a-zA-Z0-9-]+\/(?!\.{1,2}$)[\w.-]+$/
export const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
export const isId = (id: unknown) => Number.isSafeInteger(id) && Number(id) > 0
export const safe = (value: string) => value.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')

export const install: Strings = {
  op: 'Locate 1Password CLI (op) on PATH or install it with desktop integration.',
  gh: 'Locate GitHub CLI (gh) on PATH or install it.',
  cf: 'Locate Cloudflare CLI (cf) on PATH or install it with npm install -g cf.',
  tailscale: 'Locate the Tailscale CLI on PATH or install it.',
  rclone: 'Install rclone for Drive consent or reauthorization (rclone.org/downloads).',
  git: 'Install Git. Run from a trusted lab clone with a github.com origin.',
  ssh: 'Install OpenSSH and configure a trusted SSH alias for this guest.',
  'ssh-keygen': 'Install OpenSSH to verify the LAN recovery public key.',
  openssl: 'Install OpenSSL to import the staging TLS certificate.',
  lego: 'Install lego 4 or 5 for certificate issuance, or select an existing PEM pair.',
  aws: 'AWS CLI unavailable.',
  npm: 'Install Node.js with npm and ensure npm is on PATH.',
}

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
  data?: unknown
  env?: Strings
  cwd?: string
  timeout?: number
  reason?: string
  failure?: (stderr: string, code?: string) => Stop | undefined
  isolated?: boolean
}
export interface HttpOptions {
  method?: 'POST' | 'PUT' | 'GET' | 'DELETE' | 'PATCH'
  bearer?: string
  headers?: Strings
  data?: unknown
  accept?: number[]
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

export function readDomain(root: string) {
  const path = join(root, 'config/domain')
  check(localFile(path, 1024) === path, 'Restore the regular config/domain file from Git.')
  return readFileSync(path, 'utf8')
}

export class IO {
  cwd = process.cwd()
  home = homedir()
  json = false
  nonInteractive = false
  yes = false

  log(message: string) {
    if (!this.json) process.stderr.write(safe(message) + '\n')
  }

  run(tool: string, args: string[], options: RunOptions = {}): string {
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
    const result = spawnSync(program, argv, {
      cwd: options.cwd ?? this.cwd, timeout: (options.timeout ?? 90) * 1000,
      windowsHide: true, maxBuffer: 16 * 1024 * 1024, input: body(options.data),
      env: options.isolated ? options.env : childEnv(tool, options.env),
    })
    if (result.error || result.status !== 0) {
      // A diagnostic may classify a known failure. Never forward command output.
      throw options.failure?.(result.stderr?.toString('utf8') ?? '', (result.error as NodeJS.ErrnoException | undefined)?.code)
        ?? new Stop(options.reason ?? install[tool])
    }
    return result.stdout.toString('utf8').trim()
  }

  // HTTPS only, no redirects. For Proxmox, connect to the verified tailnet
  // address while checking the node's enrolled CA and DNS identity.
  async request(host: string, path: string, opts: HttpOptions): Promise<any> {
    const { data, reason, bearer, ca, address } = opts
    const headers = { 'User-Agent': 'homelab', ...opts.headers,
      ...(bearer && { Authorization: 'Bearer ' + bearer }),
      ...(data !== undefined && typeof data !== 'string' && { 'Content-Type': 'application/json' }) }
    try {
      return await new Promise((resolve, reject) => {
        const req = https({ hostname: address ?? host, servername: host, ca, agent: false,
          rejectUnauthorized: true, port: opts.port ?? 443, method: opts.method ?? 'GET', path,
          headers: { ...headers, Host: host + (opts.port ? ':' + opts.port : '') },
          signal: AbortSignal.timeout(30_000) }, response => {
          const status = response.statusCode ?? 0
          if (!(opts.accept ?? [200]).includes(status)) {
            response.destroy()
            reject(new Stop(`${reason} (HTTP ${status})`, 'provider'))
            return
          }
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', chunk => {
            size += chunk.length
            if (size > 16 * 1024 * 1024) response.destroy(new Stop(reason))
            else chunks.push(chunk)
          })
          response.on('error', reject)
          response.on('end', () => {
            if (status === 404) return resolve(null)
            try { resolve(size ? decode(Buffer.concat(chunks).toString('utf8'), reason) : {}) }
            catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.end(body(data))
      })
    } catch (error) {
      if (error instanceof Stop) throw error
      throw new Stop(reason, 'provider')
    }
  }

  checkout() {
    this.cwd = realpathSync(this.run('git', ['rev-parse', '--show-toplevel']))
    const origin = this.run('git', ['remote', 'get-url', 'origin'])
    const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)?.[1]
    check(repo && repoPattern.test(repo), install.git)
    return repo
  }

  get interactive() {
    return !this.json && !this.nonInteractive && !!process.stdin.isTTY && !!process.stderr.isTTY
  }

  async ask(message: string, hidden = false): Promise<string> {
    if (!this.interactive) throw new Stop('Continue in a private interactive terminal. ' + message, 'input_required', 3)
    const sink = new Writable({ write(_data, _encoding, done) { done() } })
    const rl = createInterface({ input: process.stdin, output: hidden ? sink : process.stderr,
      terminal: true, historySize: 0 })
    try {
      if (hidden) process.stderr.write(safe(message) + ' ')
      return await new Promise((resolve, reject) => {
        const stop = () => reject(new Stop('Stopped. Run the same command to resume.', 'cancelled', 130))
        rl.once('SIGINT', stop)
        rl.once('close', stop)
        rl.question(hidden ? '' : safe(message) + ' ', answer => resolve(answer.trim()))
      })
    } finally {
      rl.close()
      if (hidden) process.stderr.write('\n')
    }
  }

  async confirm(message: string, allowYes = false) {
    if (allowYes && this.yes) return
    const answer = await this.ask(message + ' Type yes to continue.')
    if (answer !== 'yes') throw new Stop('Stopped. No further changes made.', 'cancelled', 130)
  }

  guide(url: string, message: string) {
    this.log(message + '\n  ' + url)
    if (!this.interactive) return
    const [cmd, ...args] = process.platform === 'win32' ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
      : [process.platform === 'darwin' ? 'open' : 'xdg-open']
    const child = spawn(cmd, [...args, url], { stdio: 'ignore', detached: true, windowsHide: true, env: childEnv(cmd) })
    child.on('error', () => {}) // The URL is also displayed for a manual visit.
    child.unref()
  }

  async file(message: string, pattern?: RegExp, privateFile = false) {
    const value = (await this.ask(message)).replace(/^["']|["']$/g, '')
    if (!value) throw new Stop('Stopped. Run the same command when the file is ready.', 'cancelled', 130)
    let path: string
    try { path = localFile(value) }
    catch (error) {
      if (error instanceof Stop) throw error
      throw new Stop('Cannot open the selected file. Check its path and permissions, then run the same command to resume.')
    }
    if (privateFile) {
      const rel = relative(this.cwd, path)
      check(isAbsolute(rel) || rel.startsWith('..' + sep), 'Move private material outside the checkout first.')
    }
    check(!pattern || pattern.test(path), 'Unexpected file type. Check the selected file.')
    return path
  }
}
