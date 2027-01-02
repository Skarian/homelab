import { type SpawnSyncOptions, spawnSync } from 'node:child_process'

function start(command: string, args: string[], options: SpawnSyncOptions): string {
  const result = spawnSync(command, args, { ...options, encoding: 'utf8' })
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') {
    console.error(`${command} is not installed`)
    process.exit(1)
  }
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  return result.stdout
}

export function run(command: string, ...args: string[]): void {
  start(command, args, { stdio: 'inherit' })
}

export function runWithInput(input: string, command: string, ...args: string[]): void {
  start(command, args, { input, stdio: ['pipe', 'inherit', 'inherit'] })
}

export function read(command: string, ...args: string[]): string {
  return start(command, args, { stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}

export function enterLabRepo(): void {
  process.chdir(read('git', 'rev-parse', '--show-toplevel'))
}
