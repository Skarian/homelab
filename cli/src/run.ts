import { type SpawnSyncOptions, spawnSync } from 'node:child_process'

export class CommandFailed extends Error {
  readonly status: number

  constructor(command: string, status: number) {
    super(`${command} failed.`)
    this.status = status
  }
}

interface Result {
  status: number
  output: string
  errors: string
}

export function attempt(
  command: string,
  args: string[],
  options: SpawnSyncOptions = { stdio: ['ignore', 'pipe', 'pipe'] },
): Result {
  const result = spawnSync(command, args, { maxBuffer: 2 ** 26, ...options, encoding: 'utf8' })
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') {
    console.error(`${command} is not installed`)
    throw new CommandFailed(command, 1)
  }
  if (result.error) throw result.error
  return { status: result.status ?? 1, output: result.stdout ?? '', errors: result.stderr ?? '' }
}

function start(command: string, args: string[], options: SpawnSyncOptions): string {
  const result = attempt(command, args, options)
  if (result.status !== 0) throw new CommandFailed(command, result.status)
  return result.output
}

export function run(command: string, ...args: string[]): void {
  start(command, args, { stdio: 'inherit' })
}

export function runWithEnv(env: Record<string, string>, command: string, ...args: string[]): void {
  start(command, args, { env: { ...process.env, ...env }, stdio: 'inherit' })
}

export function runWithInput(input: string, command: string, ...args: string[]): void {
  start(command, args, { input, stdio: ['pipe', 'inherit', 'inherit'] })
}

export function read(command: string, ...args: string[]): string {
  return start(command, args, { stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}
