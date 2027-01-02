import { readdirSync } from 'node:fs'
import { run } from './run.ts'

export function deploy(name?: string): void {
  run('git', 'switch', 'main')
  run('git', 'pull', '--ff-only')
  run('git', 'diff', '--exit-code', 'origin/main')
  for (const server of name ? [name] : readdirSync('servers')) deployServer(server)
}

function deployServer(server: string): void {
  process.env.server = server
  runWithKeys('tofu', `-chdir=servers/${server}`, 'init')
  runWithKeys('tofu', `-chdir=servers/${server}`, 'apply', '-auto-approve')
  run('git', 'push', `ssh://root@${server}/srv/lab`, 'main')
  runWithKeys(
    'ssh',
    '-o',
    'SendEnv=PROXMOX_VE_PASSWORD',
    `root@${server}`,
    'ansible-playbook',
    `/srv/lab/servers/${server}/server.yml`,
  )
}

function runWithKeys(...command: string[]): void {
  run('op', 'run', '--env-file=keys.env', '--', ...command)
}
