import { readdirSync } from 'node:fs'
import { labDomain, passwordsItem } from './lab.ts'
import { run } from './run.ts'

export function deploy(name?: string): void {
  run('git', 'switch', 'main')
  run('git', 'pull', '--ff-only')
  run('git', 'diff', '--exit-code', 'origin/main')
  for (const server of name ? [name] : readdirSync('servers')) deployServer(server)
}

function deployServer(server: string): void {
  Object.assign(process.env, keysFor(server))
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

function keysFor(server: string): Record<string, string> {
  const vault = `op://${labDomain()}`
  return {
    AWS_ENDPOINT_URL_S3: `${vault}/OpenTofu/storage address`,
    AWS_ACCESS_KEY_ID: `${vault}/OpenTofu/access key id`,
    AWS_SECRET_ACCESS_KEY: `${vault}/OpenTofu/secret access key`,
    TF_VAR_record_password: `${vault}/OpenTofu/encryption password`,
    PROXMOX_VE_PASSWORD: `${vault}/${passwordsItem}/${server}`,
  }
}

function runWithKeys(...command: string[]): void {
  run('op', 'run', '--', ...command)
}
