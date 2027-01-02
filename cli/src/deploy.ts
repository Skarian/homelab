import { readdirSync } from 'node:fs'
import { labDomain, passwordsItem } from './lab.ts'
import { checkRoom } from './room.ts'
import { read, run } from './run.ts'

const planFile = '.terraform/deploy.tfplan'

export function deploy(name?: string): void {
  run('git', 'switch', 'main')
  run('git', 'pull', '--ff-only')
  run('git', 'diff', '--exit-code', 'origin/main')
  const servers = name ? [name] : readdirSync('servers')
  for (const server of servers) setUpServer(server)
  for (const server of servers) changeVms(server)
}

function setUpServer(server: string): void {
  run('git', 'push', `ssh://root@${server}/srv/lab`, 'main')
  run('ssh', '-t', `root@${server}`, 'ansible-playbook', `/srv/lab/servers/${server}/server.yml`)
}

function changeVms(server: string): void {
  Object.assign(process.env, keysFor(server))
  const tofu = ['op', 'run', '--', 'tofu', `-chdir=servers/${server}`] as const
  run(...tofu, 'init')
  run(...tofu, 'plan', `-out=${planFile}`)
  checkRoom(server, read(...tofu, 'show', '-json', planFile))
  run(...tofu, 'apply', planFile)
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
