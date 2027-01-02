import { spawnSync } from 'node:child_process'

function start(command, args, options) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  if (result.error?.code === 'ENOENT') {
    console.error(`${command} is not installed`)
    process.exit(1)
  }
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  return result.stdout
}

export function run(command, ...args) {
  start(command, args, { stdio: 'inherit' })
}

export function runWithInput(input, command, ...args) {
  start(command, args, { input, stdio: ['pipe', 'inherit', 'inherit'] })
}

export function read(command, ...args) {
  return start(command, args, { stdio: ['ignore', 'pipe', 'inherit'] }).trim()
}

export function enterLabRepo() {
  process.chdir(read('git', 'rev-parse', '--show-toplevel'))
}
