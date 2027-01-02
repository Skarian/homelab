import { existsSync, readdirSync } from 'node:fs'
import { labDomain, passwordsItem } from './lab.ts'
import { checkRoom } from './room.ts'
import { read, run } from './run.ts'

const planFile = '.terraform/deploy.tfplan'

export function deploy(name?: string, useNewDisks = false): void {
  run('git', 'switch', 'main')
  run('git', 'pull', '--ff-only')
  run('git', 'diff', '--exit-code', 'origin/main')
  const servers = name ? [name] : readdirSync('servers')
  for (const server of servers) setUpServer(server, useNewDisks)
  for (const server of servers) changeVms(server)
  for (const server of servers) setUpVms(server)
}

function setUpServer(server: string, useNewDisks: boolean): void {
  run('git', 'push', `ssh://root@${server}/srv/lab`, 'main')
  const playbook = `/srv/lab/servers/${server}/server.yml`
  const options = useNewDisks ? ['--extra-vars', 'use_new_disks=yes'] : []
  run('ssh', '-t', `root@${server}`, 'ansible-playbook', playbook, ...options)
}

function changeVms(server: string): void {
  Object.assign(process.env, keysFor(server))
  const tofu = ['op', 'run', '--', 'tofu', `-chdir=servers/${server}`] as const
  run(...tofu, 'init')
  run(...tofu, 'plan', `-out=${planFile}`)
  checkRoom(server, read(...tofu, 'show', '-json', planFile))
  run(...tofu, 'apply', planFile)
}

function setUpVms(server: string): void {
  Object.assign(process.env, keysFor(server))
  for (const file of readdirSync(`servers/${server}`)) {
    const vm = file.replace(/\.tf$/, '')
    if (vm !== 'server' && existsSync(`servers/${server}/${vm}.yml`)) setUpVm(server, vm)
  }
}

function setUpVm(server: string, vm: string): void {
  if (vm === 'backup') {
    process.env.GOOGLE_DRIVE = `op://${labDomain()}/Google Drive/rclone settings`
  }
  const sendKeys = ['-o', 'SendEnv=PROXMOX_PASSWORD GOOGLE_DRIVE']
  const inventory = ['--inventory', '/etc/ansible/vms.proxmox.yml']
  const playbook = `/srv/lab/servers/${server}/${vm}.yml`
  run(
    'op',
    'run',
    '--',
    'ssh',
    ...sendKeys,
    `root@${server}`,
    'ansible-playbook',
    ...inventory,
    playbook,
  )
}

function keysFor(server: string): Record<string, string> {
  const vault = `op://${labDomain()}`
  const rootPassword = `${vault}/${passwordsItem}/${server}`
  return {
    AWS_ENDPOINT_URL_S3: `${vault}/OpenTofu/storage address`,
    AWS_ACCESS_KEY_ID: `${vault}/OpenTofu/access key id`,
    AWS_SECRET_ACCESS_KEY: `${vault}/OpenTofu/secret access key`,
    TF_VAR_record_password: `${vault}/OpenTofu/encryption password`,
    PROXMOX_VE_PASSWORD: rootPassword,
    PROXMOX_PASSWORD: rootPassword,
  }
}
